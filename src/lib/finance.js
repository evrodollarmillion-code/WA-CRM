/**
 * finance.js — Финансовый движок Workarena CRM (ТЗ v2.0)
 * Чистые функции расчёта налогов, HR-вознаграждения и маржи по смене.
 * Ничего не пишет в БД и не делает побочных эффектов — только считает.
 */

// ───────────────────────────────────────────────────────────
// КОНСТАНТЫ (раздел 7, 11 ТЗ v2.0)
// ───────────────────────────────────────────────────────────
export const RATES = {
  VAT: 0.05,              // НДС ООО — 5%
  USN: 0.06,               // УСН — 6% от суммы без НДС
  CONSOLE: 0.022,           // Консоль — 2,2%
  MEDKNIZHKA_FUND: 10,      // Фонд медкнижки — 10 ₽ с каждой смены
  HR_SELF_EMPLOYED: 300,    // HR за смену самозанятого
  HR_NOT_SELF_EMPLOYED_HIGH: 200, // HR, если доля СМЗ по ООО/ИП ≥ 50%
  HR_NOT_SELF_EMPLOYED_LOW: 150,  // HR, если доля СМЗ по ООО/ИП < 50%
  HR_SHARE_THRESHOLD: 0.5,  // порог доли самозанятых смен
  TARGET_MARGIN: 1500,      // целевая маржа за смену по умолчанию
};

// Юрлица, к которым применяется правило доли самозанятых (раздел 6 ТЗ)
// и для которых считается НДС/УСН по умолчанию.
export const OOO_IP_ENTITIES = new Set(['mират', 'solovieva', 'soluyanov']);

// ───────────────────────────────────────────────────────────
// НДС / УСН (раздел 7)
// ───────────────────────────────────────────────────────────

/** НДС, выделенный из суммы, уже включающей НДС: НДС = Сумма_с_НДС × 5/105 */
export function vatFromGross(amountWithVat) {
  return (Number(amountWithVat) || 0) * RATES.VAT / (1 + RATES.VAT);
}

/** Цена без НДС из суммы, включающей НДС: Цена_без_НДС = Сумма_с_НДС / 1.05 */
export function netFromGross(amountWithVat) {
  return (Number(amountWithVat) || 0) / (1 + RATES.VAT);
}

/** НДС сверху к цене без НДС (если цена изначально указана без НДС). */
export function vatOnTop(amountWithoutVat) {
  return (Number(amountWithoutVat) || 0) * RATES.VAT;
}

/** УСН 6% от суммы без НДС. */
export function usnAmount(amountWithoutVat) {
  return (Number(amountWithoutVat) || 0) * RATES.USN;
}

// ───────────────────────────────────────────────────────────
// HR-вознаграждение (раздел 6) — зависит от доли смен самозанятых
// по ООО + ИП за расчётный период (по умолчанию месяц).
// ───────────────────────────────────────────────────────────

/**
 * Доля самозанятых смен по ООО/ИП.
 * @param {Array<{is_self_employed: boolean, legal_entity: string}>} shifts — смены периода
 * @returns {number} доля от 0 до 1
 */
export function selfEmployedShare(shifts) {
  const relevant = shifts.filter(s => OOO_IP_ENTITIES.has(s.legal_entity));
  if (relevant.length === 0) return 1; // нет данных — считаем как "норма", HR = 200, не штрафуем
  const selfEmployedCount = relevant.filter(s => s.is_self_employed).length;
  return selfEmployedCount / relevant.length;
}

/**
 * HR-вознаграждение за смену.
 * @param {boolean} isSelfEmployed
 * @param {string} legalEntity — код юрлица (mират / solovieva / soluyanov / gph / fl / ...)
 * @param {number} selfEmployedShareForPeriod — доля СМЗ-смен за период (0..1), нужна только для не-СМЗ по ООО/ИП
 * @returns {number}
 */
export function hrFee(isSelfEmployed, legalEntity, selfEmployedShareForPeriod = 1) {
  if (isSelfEmployed) return RATES.HR_SELF_EMPLOYED;
  if (!OOO_IP_ENTITIES.has(legalEntity)) {
    // ГПХ / ФЛ-канал / прочее — по умолчанию 150-200, используем нижнюю границу, требует ручной настройки
    return RATES.HR_NOT_SELF_EMPLOYED_LOW;
  }
  return selfEmployedShareForPeriod >= RATES.HR_SHARE_THRESHOLD
    ? RATES.HR_NOT_SELF_EMPLOYED_HIGH
    : RATES.HR_NOT_SELF_EMPLOYED_LOW;
}

// ───────────────────────────────────────────────────────────
// Расход на Консоль (раздел 7)
// ───────────────────────────────────────────────────────────

/**
 * Расход Консоль.
 * Если компенсация налога СМЗ уже включена в выплату: Выплата × 1.022
 * Если не включена: Выплата × 1.064 × 1.022
 */
export function consoleExpense(payout, taxCompensationIncluded) {
  const base = Number(payout) || 0;
  return taxCompensationIncluded
    ? base * (1 + RATES.CONSOLE)
    : base * 1.064 * (1 + RATES.CONSOLE);
}

// ───────────────────────────────────────────────────────────
// Маржа по смене (раздел 7)
// ───────────────────────────────────────────────────────────

/**
 * Считает полную финансовую раскладку одной смены по ТЗ v2.0.
 *
 * @param {object} shift
 * @param {number} shift.client_total        — сумма с заказчика (с НДС, если применимо)
 * @param {boolean} shift.is_self_employed
 * @param {string} shift.legal_entity        — код юрлица
 * @param {number} shift.employee_payout     — выплата сотруднику на руки
 * @param {boolean} [shift.tax_compensation_included] — компенсация налога СМЗ включена в выплату
 * @param {number} [shift.withdrawal_commission]       — комиссия вывода (для ИП Солуянов 2.5% при необходимости)
 * @param {number} [shift.other_expenses]    — прочие расходы по смене
 * @param {number} [shift.fixed_expense_share] — доля постоянных расходов на смену
 * @param {number} selfEmployedShareForPeriod — доля СМЗ-смен за период (для расчёта HR не-СМЗ)
 * @returns {object} полная раскладка: налоги, расходы, маржа
 */
export function calcShiftFinance(shift, selfEmployedShareForPeriod = 1) {
  const grossOrNet = Number(shift.client_total) || 0;
  const isOOOorIP = OOO_IP_ENTITIES.has(shift.legal_entity);

  // Если по смене НДС вообще не применим (ИП на патенте, ГПХ, ФЛ-канал) — налоги не считаем.
  const vatApplicable = shift.legal_entity === 'mират'; // НДС только у ООО МИРАТ ГРУПП
  const netAmount = vatApplicable ? netFromGross(grossOrNet) : grossOrNet;
  const vat = vatApplicable ? vatFromGross(grossOrNet) : 0;
  const usn = isOOOorIP ? usnAmount(netAmount) : 0;

  const payout = Number(shift.employee_payout) || 0;
  const hr = hrFee(!!shift.is_self_employed, shift.legal_entity, selfEmployedShareForPeriod);
  const medknizhka = RATES.MEDKNIZHKA_FUND;
  const withdrawalCommission = Number(shift.withdrawal_commission) || 0;
  const otherExpenses = Number(shift.other_expenses) || 0;
  const fixedShare = Number(shift.fixed_expense_share) || 0;

  const consoleCost = shift.is_self_employed
    ? consoleExpense(payout, !!shift.tax_compensation_included)
    : 0;

  // Маржа самозанятого через ООО:
  //   Цена_без_НДС − УСН − Расход_Консоль − HR − Фонд_медкнижки − Прочие − Доля_постоянки
  // Маржа не самозанятого через ООО:
  //   Цена_без_НДС − УСН − Выплата_на_руки − HR − Фонд_медкнижки − Комиссия_вывода − Прочие − Доля_постоянки
  const laborCost = shift.is_self_employed ? consoleCost : payout;
  const withdrawal = shift.is_self_employed ? 0 : withdrawalCommission;

  const actualMargin = netAmount - usn - laborCost - hr - medknizhka - withdrawal - otherExpenses - fixedShare;
  const marginPct = netAmount > 0 ? Math.round((actualMargin / netAmount) * 100) : 0;
  const plannedMargin = RATES.TARGET_MARGIN;
  const deviation = actualMargin - plannedMargin;

  let marginStatus = 'ok';
  if (actualMargin < 0) marginStatus = 'loss';
  else if (actualMargin < plannedMargin * 0.5) marginStatus = 'low';

  return {
    netAmount,          // цена без НДС
    vat,
    usn,
    consoleCost,
    hr,
    medknizhka,
    withdrawalCommission: withdrawal,
    otherExpenses,
    fixedExpenseShare: fixedShare,
    laborCost,
    plannedMargin,
    actualMargin,
    marginPct,
    deviation,
    marginStatus,       // 'ok' | 'low' | 'loss'
  };
}

// ───────────────────────────────────────────────────────────
// Рейтинг (раздел 12)
// ───────────────────────────────────────────────────────────

export const RATING_EVENTS = {
  NORMAL_SHIFT: 10,
  LATE_MINOR: -2,        // опоздание до 30 минут
  LATE_NOTIFIED: -4,      // опоздал, предупредил заранее
  LATE_NOT_NOTIFIED: -5,  // опоздал, не предупредил
  NO_SHOW_NOTIFIED: -3,   // не вышел, предупредил заранее
  // не вышел и не предупредил → итог смены 0 (обрабатывается отдельно)
  CONFLICT_NO_LOSS: -3,
  CONFLICT_WITH_LOSS: -6,
  FEEDBACK_LIGHT_POSITIVE: 1,
  FEEDBACK_GOOD: 2,
  FEEDBACK_STRONG: 3,
  HR_BONUS: 1,
};

/**
 * Баллы за смену: MAX(0; 10 − штрафы + похвала + HR-бонус + бонус руководителя)
 * @param {object} events — какие события произошли в смене
 * @param {boolean} [events.noShowNotNotified] — не вышел и не предупредил → жёсткий 0
 * @param {number} [events.penalties] — сумма штрафных баллов (положительное число, вычитается)
 * @param {number} [events.bonuses] — сумма бонусных баллов (похвала + HR + руководитель)
 */
export function calcShiftRating({ noShowNotNotified = false, penalties = 0, bonuses = 0 } = {}) {
  if (noShowNotNotified) return 0;
  return Math.max(0, RATING_EVENTS.NORMAL_SHIFT - penalties + bonuses);
}

/** Игровой уровень сотрудника по накопленному рейтингу (раздел 13). */
export function employeeLevel(totalRating) {
  const r = Number(totalRating) || 0;
  if (r >= 500) return { key: 'vip', label: '💎 VIP-специалист', color: 'text-violet-600 bg-violet-50' };
  if (r >= 301) return { key: 'golden', label: '👨‍🍳 Золотой повар', color: 'text-amber-600 bg-amber-50' };
  if (r >= 151) return { key: 'pro', label: '⭐ Профи', color: 'text-yellow-600 bg-yellow-50' };
  if (r >= 51) return { key: 'reliable', label: '✅ Надёжный', color: 'text-blue-600 bg-blue-50' };
  return { key: 'newbie', label: '🆕 Новичок', color: 'text-zinc-500 bg-zinc-100' };
}

// ───────────────────────────────────────────────────────────
// Риск-контроль (раздел 14)
// ───────────────────────────────────────────────────────────

export const RISK_LEVELS = {
  low: { label: 'Низкий', color: 'bg-emerald-500', text: 'text-emerald-700 bg-emerald-50' },
  medium: { label: 'Средний', color: 'bg-amber-500', text: 'text-amber-700 bg-amber-50' },
  high: { label: 'Высокий', color: 'bg-red-500', text: 'text-red-700 bg-red-50' },
};

/**
 * Автоматическое определение риска по смене (эвристика — итог можно переопределить вручную).
 * Низкий: самозанятый через Консоль, договор и факт совпадают.
 * Средний: ГПХ с документами, но требуется проверка.
 * Высокий: нет оформления / ФЛ-канал / требует оформления.
 */
export function suggestRiskLevel(shift) {
  if (shift.legal_entity === 'fl' || shift.requires_paperwork) return 'high';
  if (shift.legal_entity === 'gph') return 'medium';
  if (shift.is_self_employed) return 'low';
  if (OOO_IP_ENTITIES.has(shift.legal_entity)) return 'low';
  return 'medium';
}

// ───────────────────────────────────────────────────────────
// Постоянные расходы (раздел 11)
// ───────────────────────────────────────────────────────────

/** Доля постоянных расходов на смену = Постоянные_расходы_месяца / План_смен_месяца */
export function fixedExpensePerShift(monthlyFixedExpenses, plannedShiftsPerMonth) {
  if (!plannedShiftsPerMonth) return 0;
  return (Number(monthlyFixedExpenses) || 0) / plannedShiftsPerMonth;
}

/** Доля постоянных расходов на час = Постоянные_расходы_месяца / План_часов_месяца */
export function fixedExpensePerHour(monthlyFixedExpenses, plannedHoursPerMonth) {
  if (!plannedHoursPerMonth) return 0;
  return (Number(monthlyFixedExpenses) || 0) / plannedHoursPerMonth;
}
