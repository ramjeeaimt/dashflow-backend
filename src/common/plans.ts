/**
 * Packages and their limits — the single source the API enforces and the web
 * app shows. Billing is manual: a platform admin records the payment and turns
 * a package on for a set number of months.
 */
export const TRIAL_DAYS = 15;

/** Days after the end date during which a company can still work normally. */
export const GRACE_DAYS = 3;

export interface PlanDef {
  id: string;
  name: string;
  monthlyPrice: number | null; // INR; null = custom quote
  maxEmployees: number | null; // null = unlimited
  aiMonthlyTokens: number;
}

export const PLANS: Record<string, PlanDef> = {
  trial: { id: 'trial', name: 'Free trial', monthlyPrice: 0, maxEmployees: 25, aiMonthlyTokens: 20_000 },
  basic: { id: 'basic', name: 'Basic', monthlyPrice: 1999, maxEmployees: 10, aiMonthlyTokens: 80_000 },
  business: { id: 'business', name: 'Business', monthlyPrice: 4999, maxEmployees: null, aiMonthlyTokens: 300_000 },
  enterprise: { id: 'enterprise', name: 'Enterprise', monthlyPrice: null, maxEmployees: null, aiMonthlyTokens: 2_000_000 },
};

export const planOf = (id?: string | null): PlanDef => PLANS[String(id || 'trial').toLowerCase()] || PLANS.trial;

export type SubscriptionPhase = 'active' | 'ending' | 'grace' | 'expired';

/** Where a company stands today. `locked` means the app is read-only. */
export function subscriptionState(company: {
  plan?: string | null;
  trialEndsAt?: Date | string | null;
  subscriptionEndsAt?: Date | string | null;
}) {
  const plan = planOf(company?.plan);
  const raw = plan.id === 'trial' ? company?.trialEndsAt : company?.subscriptionEndsAt;
  const end = raw ? new Date(raw) : null;
  const now = Date.now();
  const msLeft = end ? end.getTime() - now : -1;
  const daysLeft = end ? Math.max(0, Math.ceil(msLeft / 86400000)) : 0;
  const graceEnds = end ? new Date(end.getTime() + GRACE_DAYS * 86400000) : null;
  let phase: SubscriptionPhase = 'active';
  // No end date recorded means open-ended: never lock a company on a guess.
  if (!end) phase = 'active';
  else if (graceEnds && graceEnds.getTime() <= now) phase = 'expired';
  else if (msLeft <= 0) phase = 'grace';
  else if (daysLeft <= 5) phase = 'ending';
  return {
    plan,
    endsAt: end,
    graceEndsAt: graceEnds,
    daysLeft: end ? daysLeft : null,
    graceDaysLeft: phase === 'grace' && graceEnds ? Math.max(0, Math.ceil((graceEnds.getTime() - now) / 86400000)) : 0,
    phase,
    locked: phase === 'expired' && enforcementOn(),
  };
}

/** Set SUBSCRIPTION_ENFORCEMENT=off to show the state without making expired workspaces read-only. */
export const enforcementOn = () => String(process.env.SUBSCRIPTION_ENFORCEMENT || 'on').toLowerCase() !== 'off';
