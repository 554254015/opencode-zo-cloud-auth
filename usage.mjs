import { invoke } from './lib.mjs'

const RECHECK_MS = 30 * 60 * 1000
const num = (v) => {
  const n = Number(v?.amount ?? v)
  return Number.isFinite(n) ? n : null
}
const money = (n) => `$${n.toFixed(2)}`
const round4 = (n) => Math.round(n * 1e4) / 1e4
const pct = (used, limit) => Math.min(100, Math.max(0, Math.round((used / limit) * 100)))

export function usageFrom(balance, spend, auth, now = Date.now()) {
  const remaining = num(balance?.credit?.remaining)
  if (balance?.credit?.status !== 'available' || remaining === null) {
    return { error: 'Zo Cloud: the credit balance is not available yet', windows: [], signIn: 'kept' }
  }
  const included = num(balance.included_credit?.amount)
  const monthly = balance.included_credit?.cadence === 'monthly'
  const periodEnd = balance.period?.end
  const limit = included && remaining <= included ? included : null

  const credits = { name: 'Credits', unit: 'USD', display: limit ? `${money(remaining)} left of ${money(limit)}` : `${money(remaining)} left` }
  if (limit) {
    credits.limit = limit
    if (limit - remaining > 0) credits.amount = round4(limit - remaining)
    credits.used = pct(limit - remaining, limit)
  }
  if (remaining <= 0) {
    credits.used = 100
    credits.resetsAt = new Date(now + RECHECK_MS).toISOString()
  } else if (monthly && periodEnd) {
    credits.resetsAt = periodEnd
  }

  const windows = [credits]
  const cost = num(spend?.recorded_cost)
  if (cost !== null) {
    const w = { name: 'Spent this month', unit: 'USD', aside: true, display: `${money(cost)} spent, ${spend.entry_count ?? 0} calls` }
    if (cost > 0) w.amount = round4(cost)
    if (periodEnd) w.resetsAt = periodEnd
    windows.push(w)
  }

  return {
    plan: balance.plan?.name,
    user: auth?.email || auth?.accountId,
    balance: money(remaining),
    windows,
    signIn: 'kept',
  }
}

export async function usage(getAuth, _provider, _ctx, { call = invoke } = {}) {
  const auth = await getAuth()
  if (auth?.type !== 'api' && auth?.type !== 'oauth') return { error: 'Zo Cloud: not signed in', windows: [], signIn: 'kept' }
  try {
    const balance = await call(auth, 'zo.billing.get_credit_balance', {})
    const spend = await call(auth, 'zo.billing.summarize_usage', { period: balance.period }).catch(() => null)
    return usageFrom(balance, spend, auth)
  } catch (e) {
    const error = e?.code === 'permission_denied' ? 'Zo Cloud: this sign-in has no billing read permission' : e?.message || String(e)
    return { error, windows: [], signIn: 'kept' }
  }
}
