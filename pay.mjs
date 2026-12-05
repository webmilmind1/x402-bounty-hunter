/**
 * x402 payment for the bounty hunter: given a URL and a body, pay whatever the
 * server asks and return its answer.
 *
 * This is the payment core from try-x402, narrowed to what an autonomous loop
 * needs. Every protection in the original is kept, because a loop that pays
 * repeatedly without a human watching needs them MORE than a one-shot CLI does:
 *
 *   - The server does NOT get to choose the token. `asset` is checked against the
 *     canonical USDC we pinned per chain. A hostile endpoint quoting a different
 *     EIP-3009 token would otherwise get a signature against a contract we never
 *     meant to spend from.
 *   - The server does NOT get to choose the price. Anything above the caller's
 *     ceiling is refused before signing. Balances are public, so "quote exactly
 *     their balance" is a one-signature drain otherwise.
 *   - The server does NOT get to choose the EIP-712 domain. Name, version, chain
 *     and verifying contract all come from our table.
 *   - The authorization window is CLAMPED, so nobody holds a live authorization
 *     over the wallet for years and settles it when it suits them.
 *   - The server still chooses payTo, unless the caller passes beforeSign. That
 *     hook runs after the pins above and before any signature. Omit it and the
 *     loop signs exactly as before.
 *
 * Gas is never needed: EIP-3009 is an off-chain signature the server broadcasts
 * and pays for.
 */
import { createPublicClient, http, formatUnits, toHex } from 'viem'
import { base, polygon, avalanche, sei } from 'viem/chains'
import { privateKeyToAccount } from 'viem/accounts'

/**
 * A Solana secret key as wallets export it: base58 that decodes to 64 bytes, so it
 * never starts with 0x and is far longer than an EVM key.
 *
 * Lives HERE rather than beside the Solana code so the two modules only point one way:
 * pay-svm imports from pay, and pay reaches pay-svm through a dynamic import inside the
 * function. A static import both ways would work by ESM's live bindings, but only
 * because nothing touches the bindings at module-evaluation time, which is a property
 * a future edit could quietly break.
 */
export function isSolanaKey(key) {
  return typeof key === 'string' && !key.startsWith('0x') && key.length >= 80 && key.length <= 92
}

/** An Algorand secret is a 25-word mnemonic, a shape no other chain here uses. Defined beside
 *  isSolanaKey rather than in pay-avm.mjs so routing never has to load the Algorand module,
 *  and so the two modules do not import each other in a circle. */
export function isAlgorandKey(key) {
  return typeof key === 'string' && key.trim().split(/\s+/).length === 25
}

const ERC20 = [
  {
    type: 'function',
    name: 'balanceOf',
    stateMutability: 'view',
    inputs: [{ type: 'address' }],
    outputs: [{ type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'name',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ type: 'string' }],
  },
]

/** Canonical USDC per chain. Ours, never the server's. */
export const NETWORKS = {
  base: { chain: base, usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', domain: 'USDC' },
  polygon: { chain: polygon, usdc: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359', domain: 'USDC' },
  avalanche: {
    chain: avalanche,
    usdc: '0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E',
    domain: 'USDC',
  },
  sei: { chain: sei, usdc: '0xe15fc38f6d8c56af07bbcbe3baf5708a2bf42392', domain: 'USDC' },
}

/** CAIP-2 id -> the friendly name our table is keyed by. Chain ids come from viem's own
 *  chain objects, so this cannot drift from the contracts pinned above. */
const FRIENDLY_BY_CAIP2 = Object.fromEntries(
  Object.entries(NETWORKS).map(([name, n]) => [`eip155:${n.chain.id}`, name]),
)

/** 'base' or 'eip155:8453' -> 'base'; anything we do not pay on -> undefined. */
export function friendlyNetwork(network) {
  if (NETWORKS[network]) return network
  return FRIENDLY_BY_CAIP2[network]
}

export class PaymentRefused extends Error {
  constructor(reason, detail) {
    super(detail)
    this.reason = reason
  }
}

/**
 * Where the paid request goes, or a refusal.
 *
 * fetch follows redirects without saying so. If the address that was asked sends the
 * request to ANOTHER origin, the 402 and its terms come from a server nobody chose,
 * while every check (and the beforeSign hook) still names the address that was asked.
 * So a redirect that leaves the origin is refused before anything is signed. A redirect
 * that stays on the same origin (a renamed path) is followed: the paid request goes to
 * the address that actually answered.
 */
export function payTarget(url, res) {
  if (!res?.redirected) return url
  let asked
  let answered
  try {
    asked = new URL(url).origin
    answered = new URL(res.url).origin
  } catch {
    throw new PaymentRefused('redirected', 'the request was redirected to an address that could not be read. Nothing was signed.')
  }
  if (asked !== answered) {
    throw new PaymentRefused(
      'redirected',
      `asked ${asked} and was redirected to ${answered}. Nothing was signed. Request that address directly if you trust it.`,
    )
  }
  return res.url
}

/**
 * Optional counterparty check. Asset, network, and the price ceiling have
 * already been pinned. A missing hook is the default: nothing extra runs.
 * Throw PaymentRefused to stop the loop. Any other throw becomes
 * PaymentRefused reason `before-sign`, so a hook failure cannot fall through
 * into a signature.
 */
export async function applyBeforeSign(beforeSign, terms) {
  if (beforeSign == null) return
  if (typeof beforeSign !== 'function') {
    throw new PaymentRefused('before-sign', 'beforeSign must be a function')
  }
  try {
    await beforeSign(terms)
  } catch (err) {
    if (err instanceof PaymentRefused) throw err
    const detail = err instanceof Error && err.message ? err.message : 'beforeSign refused the payment'
    throw new PaymentRefused('before-sign', detail)
  }
}

/**
 * Terms a clearance can bind to this 402.
 *
 * `resource` is the address THIS client asked for and is about to pay. It is never taken
 * from the 402: a hook that clears a payment by resource ("I trust anything under this
 * address") must not be answerable by the server it is checking, or any server could
 * name a trusted address and be cleared. What the server SAYS the resource is travels
 * separately as `claimedResource` (null when it says nothing), for a hook that wants to
 * refuse when the two differ.
 */
export function clearanceTerms({ url, pick, challenge, priceUsd, amount }) {
  const envelope = challenge?.resource
  const claimed =
    typeof envelope === 'string' ? envelope : envelope?.url ? String(envelope.url) : ''
  return {
    url,
    payTo: String(pick.payTo ?? ''),
    network: String(pick.network ?? ''),
    asset: String(pick.asset ?? ''),
    scheme: String(pick.scheme ?? 'exact'),
    amount: amount.toString(),
    priceUsd,
    resource: url,
    claimedResource: claimed || null,
    accept: pick,
    challenge,
  }
}

/** Read the 402 challenge from either dialect: v1 in the body, v2 on the header.
 *  Exported so the Solana path in pay-svm.mjs reads a challenge exactly the same way
 *  rather than keeping a second copy that could drift. */
export function readChallenge(res, bodyText) {
  try {
    const challenge = JSON.parse(bodyText)
    // The dialect is a property of the CONTENT, not of where it travelled. Since
    // 2026-10-15 the DeskCrew door puts the version 2 object in the body as well as on
    // the header, and a version 2 body read as "v1" sent every CAIP-2 network to the
    // friendly-name table and refused the lot as no-payable-network.
    return { challenge, dialect: challenge?.x402Version === 2 ? 'v2' : 'v1' }
  } catch {
    /* not JSON */
  }
  const header = res.headers.get('payment-required')
  if (header) {
    try {
      return {
        challenge: JSON.parse(Buffer.from(header, 'base64').toString('utf8')),
        dialect: 'v2',
      }
    } catch {
      /* not v2 either */
    }
  }
  return { challenge: null, dialect: null }
}

/**
 * POST to an x402 endpoint, paying if it asks.
 *
 * Returns { paid, status, body, tx, priceUsd }. Throws PaymentRefused when a term
 * is unacceptable, so the caller can stop the loop rather than retry into a trap.
 */
export async function payAndPost({ url, body, privateKey, maxPriceUsd, rpcUrl = undefined, beforeSign }) {
  // A Solana key means the Solana scheme: a different signature, a different address
  // space, and a transaction rather than a typed-data signature. Routed on the key's
  // own shape so the caller never has to declare which chain it holds.
  if (isSolanaKey(privateKey)) {
    const { payAndPostSvm } = await import('./pay-svm.mjs')
    return payAndPostSvm({ url, body, privateKey, maxPriceUsd, beforeSign })
  }
  // A 25-word mnemonic is an Algorand key. Same reasoning, a third address space: base32,
  // case-sensitive, and an atomic group rather than a single transaction.
  if (isAlgorandKey(privateKey)) {
    const { payAndPostAvm } = await import('./pay-avm.mjs')
    return payAndPostAvm({ url, body, privateKey, maxPriceUsd, beforeSign })
  }

  const account = privateKeyToAccount(privateKey)

  // Ask for the version 1 body. This payer's proven path signs the version 1 shape and
  // pays on X-PAYMENT; a door that answers version 2 by default (DeskCrew, 2026-10-15)
  // honours the header, and one that ignores it is still read correctly below, where a
  // version 2 body is paid on PAYMENT-SIGNATURE with its CAIP-2 network id.
  const first = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x402-version': '1' },
    body: JSON.stringify(body),
  })
  const firstText = await first.text()

  // Free, or already satisfied: nothing to pay.
  if (first.status !== 402) {
    return { paid: false, status: first.status, body: firstText, tx: null, priceUsd: '0' }
  }

  // The 402 must come from the origin that was asked. Everything checked below, and the
  // beforeSign hook, is about `url`; a redirect to somewhere else would make all of it a
  // check on the wrong server. The paid request then goes to the address that answered.
  const target = payTarget(url, first)

  const { challenge, dialect } = readChallenge(first, firstText)
  if (!challenge) throw new PaymentRefused('unreadable-402', 'the 402 carried no readable terms')

  const accepts = challenge.accepts || []
  // A version 1 accept names the chain ('base'); a version 2 accept uses its CAIP-2 id
  // ('eip155:8453'). Both resolve to OUR table, never to anything the server supplies.
  const pick = accepts.find((a) => friendlyNetwork(a.network))
  if (!pick) {
    throw new PaymentRefused(
      'no-payable-network',
      `server accepts ${accepts.map((a) => a.network).join(', ') || 'nothing'}; we can pay ${Object.keys(NETWORKS).join(', ')}`,
    )
  }
  const net = NETWORKS[friendlyNetwork(pick.network)]

  // ⚠️ The token is ours to decide, not the server's.
  if (pick.asset && pick.asset.toLowerCase() !== net.usdc.toLowerCase()) {
    throw new PaymentRefused(
      'non-usdc-asset',
      `server asked to be paid in ${pick.asset}, which is not canonical USDC on ${pick.network}`,
    )
  }

  const atomic = BigInt(pick.maxAmountRequired ?? pick.amount ?? 0)
  const priceUsd = formatUnits(atomic, 6)

  // ⚠️ A ceiling the server cannot move. This is the loop's spend safety.
  if (atomic > BigInt(Math.round(maxPriceUsd * 1e6))) {
    throw new PaymentRefused(
      'over-max-price',
      `server asked ${priceUsd} USDC, above the ${maxPriceUsd} ceiling. Nothing was signed.`,
    )
  }

  const pub = createPublicClient({ chain: net.chain, transport: http(rpcUrl || undefined) })
  const balance = await pub.readContract({
    address: net.usdc,
    abi: ERC20,
    functionName: 'balanceOf',
    args: [account.address],
  })
  if (balance < atomic) {
    throw new PaymentRefused(
      'insufficient-funds',
      `need ${priceUsd} USDC on ${pick.network}, wallet holds ${formatUnits(balance, 6)}. Fund ${account.address} (no gas token needed).`,
    )
  }

  // EIP-3009: an off-chain signature the server broadcasts and pays gas for.
  const nonce = toHex(crypto.getRandomValues(new Uint8Array(32)))
  const now = Math.floor(Date.now() / 1000)
  const validBefore = String(now + Math.min(Number(pick.maxTimeoutSeconds) || 300, 600))

  let domainName = net.domain
  try {
    domainName = await pub.readContract({ address: net.usdc, abi: ERC20, functionName: 'name' })
  } catch {
    /* keep the pinned value */
  }

  // Counterparty. After the pins, before EIP-3009. Unset means the loop signs.
  await applyBeforeSign(
    beforeSign,
    clearanceTerms({ url, pick, challenge, priceUsd, amount: atomic }),
  )

  const signature = await account.signTypedData({
    // Every field from OUR table. The server shifts none of it.
    domain: {
      name: domainName,
      version: '2',
      chainId: net.chain.id,
      verifyingContract: net.usdc,
    },
    types: {
      TransferWithAuthorization: [
        { name: 'from', type: 'address' },
        { name: 'to', type: 'address' },
        { name: 'value', type: 'uint256' },
        { name: 'validAfter', type: 'uint256' },
        { name: 'validBefore', type: 'uint256' },
        { name: 'nonce', type: 'bytes32' },
      ],
    },
    primaryType: 'TransferWithAuthorization',
    message: {
      from: account.address,
      to: pick.payTo,
      value: atomic,
      validAfter: 0n,
      validBefore: BigInt(validBefore),
      nonce,
    },
  })

  const payload = {
    signature,
    authorization: {
      from: account.address,
      to: pick.payTo,
      value: atomic.toString(),
      validAfter: '0',
      validBefore,
      nonce,
    },
  }
  const envelope =
    dialect === 'v2'
      ? {
          x402Version: 2,
          accepted: { scheme: pick.scheme ?? 'exact', network: pick.network },
          payload,
        }
      : { x402Version: 1, scheme: pick.scheme ?? 'exact', network: pick.network, payload }

  const paid = await fetch(target, {
    method: 'POST',
    // A signed payment is never carried across a redirect.
    redirect: 'error',
    headers: {
      'content-type': 'application/json',
      [dialect === 'v2' ? 'PAYMENT-SIGNATURE' : 'X-PAYMENT']: Buffer.from(
        JSON.stringify(envelope),
      ).toString('base64'),
    },
    body: JSON.stringify(body),
  })
  const paidText = await paid.text()

  // No receipt means no settlement, so nothing was charged. Reported honestly
  // rather than assumed, because the loop's accounting depends on it.
  const receipt = paid.headers.get('payment-response') || paid.headers.get('x-payment-response')
  let tx = null
  if (receipt) {
    try {
      tx = JSON.parse(Buffer.from(receipt, 'base64').toString('utf8')).transaction ?? null
    } catch {
      /* unreadable receipt: treat as unsettled */
    }
  }

  return { paid: Boolean(tx), status: paid.status, body: paidText, tx, priceUsd }
}
