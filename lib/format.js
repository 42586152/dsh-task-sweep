/**
 * Number formatting shared by the receipts and the handoff ledger.
 *
 * Lives in its own module so the two can never disagree about what "1.1 MB" means --
 * the ledger reports numbers the receipts already printed, and a second copy of this
 * arithmetic is exactly how those two drift apart.
 */

export function formatBytes(bytes) {
  const n = Number(bytes) || 0
  if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB'
  if (n >= 1024) return Math.round(n / 1024) + ' KB'
  return Math.round(n) + ' B'
}

export function formatTokens(tokens) {
  const n = Number(tokens) || 0
  return n >= 10000 ? (n / 1000).toFixed(1) + 'k token' : Math.round(n) + ' token'
}

/** 1234567 -> "1,234,567" (the ledger prints raw byte counts too). */
export function withCommas(value) {
  const n = Math.round(Number(value) || 0)
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}
