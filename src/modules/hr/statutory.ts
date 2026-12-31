/**
 * Indian statutory payroll maths, kept free of database code so it can be
 * reasoned about (and tested) on its own. Figures follow the rules in force
 * for FY 2025-26 onwards. They are estimates: HR should confirm state PT slabs
 * and final tax with their accountant.
 */

export interface StructureInput {
  monthlyGross: number;
  basicPercent: number;
  hraPercent: number;
  conveyance: number;
}

export interface Earnings {
  basic: number;
  hra: number;
  conveyance: number;
  special: number;
  gross: number;
}

const r0 = (n: number) => Math.round(Number(n) || 0);

export function splitEarnings(s: StructureInput, ratio = 1): Earnings {
  const gross = Math.max(0, Number(s.monthlyGross) || 0);
  const basic = (gross * (Number(s.basicPercent) || 50)) / 100;
  const hra = Math.min(gross - basic, (basic * (Number(s.hraPercent) || 0)) / 100);
  const conveyance = Math.min(Math.max(0, gross - basic - hra), Number(s.conveyance) || 0);
  const special = Math.max(0, gross - basic - hra - conveyance);
  const k = Math.max(0, Math.min(1, ratio));
  return {
    basic: r0(basic * k),
    hra: r0(hra * k),
    conveyance: r0(conveyance * k),
    special: r0(special * k),
    gross: r0(gross * k),
  };
}

/** Monthly professional tax by state, on the month's earned gross. */
export const PT_STATES: Record<string, { label: string; calc: (gross: number, month: number) => number }> = {
  none: { label: 'No professional tax', calc: () => 0 },
  karnataka: { label: 'Karnataka', calc: (g, m) => (g >= 25000 ? (m === 2 ? 300 : 200) : 0) },
  maharashtra: {
    label: 'Maharashtra',
    calc: (g, m) => (g > 10000 ? (m === 2 ? 300 : 200) : g > 7500 ? 175 : 0),
  },
  west_bengal: {
    label: 'West Bengal',
    calc: (g) => (g > 40000 ? 200 : g > 25000 ? 150 : g > 15000 ? 130 : g > 10000 ? 110 : 0),
  },
  telangana: { label: 'Telangana', calc: (g) => (g > 20000 ? 200 : g > 15000 ? 150 : 0) },
  andhra_pradesh: { label: 'Andhra Pradesh', calc: (g) => (g > 20000 ? 200 : g > 15000 ? 150 : 0) },
  gujarat: { label: 'Gujarat', calc: (g) => (g >= 12000 ? 200 : 0) },
  madhya_pradesh: {
    label: 'Madhya Pradesh',
    calc: (g, m) => {
      const annual = g * 12;
      if (annual > 400000) return m === 3 ? 212 : 208;
      if (annual > 300000) return 167;
      if (annual > 225000) return 125;
      return 0;
    },
  },
  odisha: { label: 'Odisha', calc: (g, m) => (g * 12 > 300000 ? (m === 2 ? 300 : 200) : g * 12 > 160000 ? 125 : 0) },
  assam: { label: 'Assam', calc: (g) => (g > 25000 ? 208 : g > 15000 ? 180 : 0) },
};

export function professionalTax(state: string | null | undefined, earnedGross: number, month: number) {
  const fn = PT_STATES[String(state || 'none').toLowerCase()] || PT_STATES.none;
  return r0(fn.calc(earnedGross, month));
}

interface Slab { upto: number; rate: number }

const NEW_SLABS: Slab[] = [
  { upto: 400000, rate: 0 },
  { upto: 800000, rate: 5 },
  { upto: 1200000, rate: 10 },
  { upto: 1600000, rate: 15 },
  { upto: 2000000, rate: 20 },
  { upto: 2400000, rate: 25 },
  { upto: Infinity, rate: 30 },
];

const OLD_SLABS: Slab[] = [
  { upto: 250000, rate: 0 },
  { upto: 500000, rate: 5 },
  { upto: 1000000, rate: 20 },
  { upto: Infinity, rate: 30 },
];

function slabTax(taxable: number, slabs: Slab[]) {
  let tax = 0;
  let prev = 0;
  for (const s of slabs) {
    if (taxable <= prev) break;
    tax += ((Math.min(taxable, s.upto) - prev) * s.rate) / 100;
    prev = s.upto;
  }
  return tax;
}

export interface DeclarationTotals {
  s80C: number;
  s80D: number;
  s80CCD1B: number;
  s24B: number;
  s80E: number;
  s80G: number;
  other: number;
  rentPaidMonthly: number;
  metroCity: boolean;
}

export const EMPTY_DECLARATION: DeclarationTotals = {
  s80C: 0, s80D: 0, s80CCD1B: 0, s24B: 0, s80E: 0, s80G: 0, other: 0, rentPaidMonthly: 0, metroCity: false,
};

export interface TaxResult {
  regime: 'new' | 'old';
  annualGross: number;
  standardDeduction: number;
  hraExemption: number;
  chapterVIA: number;
  taxable: number;
  tax: number;
  rebate: number;
  cess: number;
  annualTax: number;
}

/** Surcharge bands on income tax: [taxable above, rate]. The new regime stops at 25%. */
const SURCHARGE_BANDS: Array<[number, number]> = [
  [50000000, 0.37],
  [20000000, 0.25],
  [10000000, 0.15],
  [5000000, 0.1],
];

/**
 * Tax plus surcharge, with marginal relief: above a band, the extra tax and
 * surcharge may not exceed the extra income over that band.
 */
function withSurcharge(taxable: number, tax: number, slabs: Slab[], regime: 'new' | 'old'): number {
  const bands = SURCHARGE_BANDS.map(([at, rate]) => [at, regime === 'new' ? Math.min(rate, 0.25) : rate] as [number, number]);
  const band = bands.find(([at]) => taxable > at);
  if (!band || tax <= 0) return tax;
  const [at, rate] = band;
  const full = tax * (1 + rate);
  // Tax (with the lower band's surcharge) on income exactly at the band edge.
  const lower = bands.find(([edge]) => at > edge);
  const atEdge = slabTax(at, slabs) * (1 + (lower ? lower[1] : 0));
  return Math.min(full, atEdge + (taxable - at));
}

/**
 * Yearly income tax for salary income only.
 * new regime: ₹75,000 standard deduction, rebate up to ₹12 lakh taxable (with marginal relief).
 * old regime: ₹50,000 standard deduction, HRA exemption, Chapter VI-A deductions, rebate up to ₹5 lakh.
 */
export function annualTax(
  regime: 'new' | 'old',
  annualGross: number,
  opts: { annualBasic: number; annualHra: number; annualPf: number; decl?: DeclarationTotals },
): TaxResult {
  const decl = opts.decl || EMPTY_DECLARATION;
  if (regime === 'new') {
    const standardDeduction = 75000;
    const taxable = Math.max(0, annualGross - standardDeduction);
    const tax = slabTax(taxable, NEW_SLABS);
    let rebate = 0;
    if (taxable <= 1200000) rebate = tax;
    else if (tax > taxable - 1200000) rebate = tax - (taxable - 1200000); // marginal relief
    const after = withSurcharge(taxable, Math.max(0, tax - rebate), NEW_SLABS, 'new');
    const cess = after * 0.04;
    return { regime, annualGross, standardDeduction, hraExemption: 0, chapterVIA: 0, taxable, tax: r0(tax), rebate: r0(rebate), cess: r0(cess), annualTax: r0(after + cess) };
  }
  const standardDeduction = 50000;
  const rent = (decl.rentPaidMonthly || 0) * 12;
  const hraExemption = rent > 0
    ? Math.max(0, Math.min(opts.annualHra, rent - 0.1 * opts.annualBasic, (decl.metroCity ? 0.5 : 0.4) * opts.annualBasic))
    : 0;
  const beforeDonations =
    Math.min(150000, decl.s80C + opts.annualPf) +
    Math.min(75000, decl.s80D) +
    Math.min(50000, decl.s80CCD1B) +
    Math.min(200000, decl.s24B) +
    decl.s80E + decl.other;
  // 80G: donations count up to 10% of the income left after the other deductions
  // (the common "with limit" rule). HR should verify the amount and the "other" lines.
  const s80GLimit = 0.1 * Math.max(0, annualGross - standardDeduction - hraExemption - beforeDonations);
  const chapterVIA = beforeDonations + Math.min(decl.s80G, s80GLimit);
  const taxable = Math.max(0, annualGross - standardDeduction - hraExemption - chapterVIA);
  const tax = slabTax(taxable, OLD_SLABS);
  const rebate = taxable <= 500000 ? Math.min(tax, 12500) : 0;
  const after = withSurcharge(taxable, Math.max(0, tax - rebate), OLD_SLABS, 'old');
  const cess = after * 0.04;
  return { regime, annualGross, standardDeduction, hraExemption: r0(hraExemption), chapterVIA: r0(chapterVIA), taxable: r0(taxable), tax: r0(tax), rebate: r0(rebate), cess: r0(cess), annualTax: r0(after + cess) };
}

export function declarationTotals(items: any[] = [], rentPaidMonthly = 0, metroCity = false, useVerified = false): DeclarationTotals {
  const t: DeclarationTotals = { ...EMPTY_DECLARATION, rentPaidMonthly: Number(rentPaidMonthly) || 0, metroCity: Boolean(metroCity) };
  for (const i of items || []) {
    const amt = Number(useVerified && i.verifiedAmount != null ? i.verifiedAmount : i.amount) || 0;
    switch (i.section) {
      case '80C': t.s80C += amt; break;
      case '80D': t.s80D += amt; break;
      case '80CCD1B': t.s80CCD1B += amt; break;
      case '24B': t.s24B += amt; break;
      case '80E': t.s80E += amt; break;
      case '80G': t.s80G += amt; break;
      default: t.other += amt;
    }
  }
  return t;
}

/** Financial year label (April-March) for a payroll month. */
export const fyOf = (month: number, year: number) => {
  const start = month >= 4 ? year : year - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
};

/** The 12 (month, year) pairs of a financial year, April first. */
export const fyMonths = (fy: string) => {
  const start = Number(fy.slice(0, 4));
  return Array.from({ length: 12 }, (_, i) => {
    const m = ((3 + i) % 12) + 1;
    return { month: m, year: m >= 4 ? start : start + 1 };
  });
};
