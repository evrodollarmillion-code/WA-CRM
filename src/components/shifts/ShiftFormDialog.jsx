import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { entities } from '@/api/entities';
import { toast } from 'sonner';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { Switch } from '@/components/ui/switch';
import { Copy } from 'lucide-react';
import { SHIFT_STATUSES, PAYMENT_STATUSES, PAYOUT_STATUSES, RATINGS } from '@/lib/constants';
import { useDict } from '@/lib/SettingsContext';
import { calcShiftFinance, selfEmployedShare, hrFee as calcHrFee, suggestRiskLevel, RISK_LEVELS } from '@/lib/finance';

const EMPTY = {
  date: new Date().toISOString().slice(0, 10),
  client_name: '', object_name: '', legal_entity: '',
  employee_name: '', employee_phone: '', position: '', work_type: '',
  is_self_employed: false,
  hours: '', employee_rate: '', employee_payout: '',
  adjustment: '', extra_amount: '',
  client_rate: '', client_extra: '', client_total: '',
  hr_salary: '',
  status: 'planned', payment_status: 'not_invoiced', payout_status: 'pending',
  rating: '', notes: '',
  // ── ТЗ v2.0 ──
  tax_compensation_included: true, // компенсация налога СМЗ уже включена в выплату
  withdrawal_commission: '',        // комиссия вывода (напр. ИП Солуянов 2.5%)
  other_expenses: '',
  requires_paperwork: false,
  risk_level: '',                   // если пусто — берём автоопределение из finance.js
  risk_reason: '',
  manager_comment: '',
};

function fmtMoney(n) {
  if (!n) return '0 ₽';
  return new Intl.NumberFormat('ru-RU', { style: 'currency', currency: 'RUB', maximumFractionDigits: 0 }).format(n);
}

// Числовые поля формы. Пустая строка ломает insert в Postgres (numeric type),
// поэтому перед отправкой приводим '' -> null, а остальное -> Number.
const NUMERIC_FIELDS = [
  'hours', 'employee_rate', 'employee_payout', 'adjustment', 'extra_amount',
  'client_rate', 'client_extra', 'client_total', 'hr_salary', 'rating',
  'withdrawal_commission', 'other_expenses',
];
const toNum = (v) => (v === '' || v === null || v === undefined) ? null : Number(v);
function sanitizeNumbers(data) {
  const out = { ...data };
  for (const key of NUMERIC_FIELDS) {
    if (key in out) out[key] = toNum(out[key]);
  }
  return out;
}

export default function ShiftFormDialog({ open, onClose, shift, duplicateFrom }) {
  const qc = useQueryClient();
  const dict = useDict();
  const POSITIONS = dict.positions;
  const WORK_TYPES = dict.work_types;
  const LEGAL_ENTITIES = dict.legal_entities;
  const [form, setForm] = useState(EMPTY);
  const isEdit = !!shift?.id;
  const isDuplicate = !!duplicateFrom;

  const { data: clients = [] } = useQuery({ queryKey: ['clients'], queryFn: () => entities.Client.list() });
  const { data: employees = [] } = useQuery({ queryKey: ['employees'], queryFn: () => entities.Employee.list() });
  // Все смены — нужны только для расчёта доли самозанятых смен по ООО/ИП за месяц (раздел 6 ТЗ v2.0).
  // Берём общий список смен (уже грузится на странице Shifts и кэшируется react-query, доп. нагрузки нет).
  const { data: allShifts = [] } = useQuery({ queryKey: ['shifts'], queryFn: () => entities.Shift.list(), staleTime: 60_000 });

  useEffect(() => {
    if (shift) {
      setForm({ ...EMPTY, ...shift });
    } else if (duplicateFrom) {
      // Дублирование: копируем всё кроме id и дат оплаты, обновляем дату на сегодня
      const { id, created_at, updated_at, ...rest } = duplicateFrom;
      setForm({
        ...EMPTY,
        ...rest,
        date: new Date().toISOString().slice(0, 10),
        status: 'planned',
        payment_status: 'not_invoiced',
        payout_status: 'pending',
      });
    } else {
      setForm(EMPTY);
    }
  }, [shift, duplicateFrom, open]);

  // Автоподстановка сотрудника (ставки из базы)
  function handleEmployeeSelect(name) {
    const emp = employees.find(e => e.full_name === name);
    setForm(f => recalc({
      ...f,
      employee_name: name,
      employee_phone: emp?.phone || f.employee_phone,
      is_self_employed: emp?.is_self_employed ?? f.is_self_employed,
    }));
  }

  // Автоподстановка заказчика (ставки из базы)
  function handleClientSelect(name) {
    const client = clients.find(c => c.name === name);
    setForm(f => recalc({
      ...f,
      client_name: name,
      legal_entity: client?.legal_entity || f.legal_entity,
      object_name: client?.default_object || f.object_name,
      client_rate: client?.client_rate_default || f.client_rate,
    }));
  }

  // Авторасчёт: ФОТ, итог заказчику, маржа, налог
  function recalc(updated) {
    const hours = parseFloat(updated.hours) || 0;
    const empRate = parseFloat(updated.employee_rate) || 0;
    const adjustment = parseFloat(updated.adjustment) || 0;
    const extra = parseFloat(updated.extra_amount) || 0;
    const clientRate = parseFloat(updated.client_rate) || 0;
    const clientExtra = parseFloat(updated.client_extra) || 0;

    const empPayout = hours * empRate + adjustment + extra;
    const clientTotal = hours * clientRate + clientExtra;

    return { ...updated, employee_payout: empPayout || '', client_total: clientTotal || '' };
  }

  function set(field, value) {
    setForm(f => recalc({ ...f, [field]: value }));
  }

  // Доля самозанятых смен по ООО/ИП за текущий месяц (раздел 6 ТЗ v2.0) —
  // нужна, чтобы понять HR-вознаграждение для не-самозанятого сотрудника (150 ₽ или 200 ₽).
  const currentMonthShifts = (allShifts || []).filter(s => {
    if (!s.date) return false;
    return s.date.slice(0, 7) === form.date?.slice(0, 7);
  });
  const monthSelfEmployedShare = selfEmployedShare(currentMonthShifts);

  // Полная финансовая раскладка смены по формулам ТЗ v2.0.
  const finance = calcShiftFinance(
    {
      client_total: form.client_total,
      is_self_employed: form.is_self_employed,
      legal_entity: form.legal_entity,
      employee_payout: form.employee_payout,
      tax_compensation_included: form.tax_compensation_included,
      withdrawal_commission: form.withdrawal_commission,
      other_expenses: form.other_expenses,
      fixed_expense_share: 0, // считается на уровне отчётов/аналитики, не в форме одной смены
    },
    monthSelfEmployedShare,
  );

  const suggestedHr = calcHrFee(!!form.is_self_employed, form.legal_entity, monthSelfEmployedShare);
  const effectiveRisk = form.risk_level || suggestRiskLevel(form);
  const riskInfo = RISK_LEVELS[effectiveRisk] || RISK_LEVELS.low;

  // Старые переменные ниже оставлены для обратной совместимости вёрстки превью.
  const clientTotal = parseFloat(form.client_total) || 0;
  const empPayout = parseFloat(form.employee_payout) || 0;
  const hrSalary = parseFloat(form.hr_salary) || suggestedHr;
  const taxAmount = Math.round(finance.usn + finance.vat);
  const margin = finance.actualMargin;
  const marginPct = finance.marginPct;

  const saveMutation = useMutation({
    mutationFn: (data) => isEdit ? entities.Shift.update(shift.id, data) : entities.Shift.create(data),
    onSuccess: () => {
      qc.invalidateQueries(['shifts']);
      toast.success(isEdit ? 'Смена обновлена' : isDuplicate ? 'Смена продублирована' : 'Смена добавлена');
      onClose();
    },
    onError: (e) => toast.error('Ошибка: ' + e.message),
  });

  function handleSubmit(e) {
    e.preventDefault();
    if (!form.date || !form.client_name) { toast.error('Заполните дату и заказчика'); return; }
    const payload = sanitizeNumbers({
      ...form,
      // Если HR не введён вручную — подставляем расчётное значение по правилу ТЗ v2.0
      hr_salary: form.hr_salary !== '' ? form.hr_salary : suggestedHr,
      vat_amount: finance.vat,
      usn_amount: finance.usn,
      console_expense: finance.consoleCost,
      hr_fee: form.hr_salary !== '' ? Number(form.hr_salary) : suggestedHr,
      medknizhka_fund: finance.medknizhka,
      actual_margin: finance.actualMargin,
      planned_margin: finance.plannedMargin,
      margin_pct: finance.marginPct,
      margin_status: finance.marginStatus,
      risk_level: effectiveRisk,
    });
    saveMutation.mutate(payload);
  }

  const clientNames = [...new Set(clients.map(c => c.name).filter(Boolean))];
  const employeeNames = [...new Set(employees.map(e => e.full_name).filter(Boolean))];

  const titleLabel = isDuplicate ? '📋 Дублировать смену' : isEdit ? 'Редактировать смену' : 'Новая смена';

  return (
    <Dialog open={open} onOpenChange={onClose}>
      <DialogContent className="max-w-3xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{titleLabel}</DialogTitle>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-6">
          {/* Основное */}
          <div>
            <h3 className="text-xs font-semibold text-zinc-500 uppercase tracking-wide mb-3">Основное</h3>
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <Label>Дата *</Label>
                <Input type="date" value={form.date} onChange={e => set('date', e.target.value)} required />
              </div>
              <div className="space-y-1.5">
                <Label>Тип работ</Label>
                <Select value={form.work_type} onValueChange={v => set('work_type', v)}>
                  <SelectTrigger><SelectValue placeholder="Выберите тип" /></SelectTrigger>
                  <SelectContent>{WORK_TYPES.map(t => <SelectItem key={t.value} value={t.value}>{t.label}</SelectItem>)}</SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label>Заказчик *</Label>
                <Select value={form.client_name} onValueChange={handleClientSelect}>
                  <SelectTrigger><SelectValue placeholder="Выберите" /></SelectTrigger>
                  <SelectContent>{clientNames.map(n => <SelectItem key={n} value={n}>{n}</SelectItem>)}</SelectContent>
                </Select>
                {!clientNames.includes(form.client_name) && (
                  <Input placeholder="Введите вручную" value={form.client_name} onChange={e => set('client_name', e.target.value)} />
                )}
              </div>
              <div className="space-y-1.5">
                <Label>Объект / Адрес</Label>
                <Input value={form.object_name} onChange={e => set('object_name', e.target.value)} placeholder="Название объекта" />
              </div>
              <div className="space-y-1.5">
                <Label>Юр. лицо</Label>
                <Select value={form.legal_entity} onValueChange={v => set('legal_entity', v)}>
                  <SelectTrigger><SelectValue placeholder="Юр. лицо" /></SelectTrigger>
                  <SelectContent>{LEGAL_ENTITIES.map(e => <SelectItem key={e.value} value={e.value}>{e.label} ({(e.tax_rate*100).toFixed(0)}%)</SelectItem>)}</SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label>Статус смены</Label>
                <Select value={form.status} onValueChange={v => set('status', v)}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>{SHIFT_STATUSES.map(s => <SelectItem key={s.value} value={s.value}>{s.label}</SelectItem>)}</SelectContent>
                </Select>
              </div>
            </div>
          </div>

          {/* Сотрудник */}
          <div>
            <h3 className="text-xs font-semibold text-zinc-500 uppercase tracking-wide mb-3">Сотрудник</h3>
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <Label>ФИО сотрудника</Label>
                <Select value={form.employee_name} onValueChange={handleEmployeeSelect}>
                  <SelectTrigger><SelectValue placeholder="Выберите" /></SelectTrigger>
                  <SelectContent>{employeeNames.map(n => <SelectItem key={n} value={n}>{n}</SelectItem>)}</SelectContent>
                </Select>
                {!employeeNames.includes(form.employee_name) && (
                  <Input placeholder="Введите вручную" value={form.employee_name} onChange={e => set('employee_name', e.target.value)} />
                )}
              </div>
              <div className="space-y-1.5">
                <Label>Телефон</Label>
                <Input value={form.employee_phone} onChange={e => set('employee_phone', e.target.value)} placeholder="+7..." />
              </div>
              <div className="space-y-1.5">
                <Label>Должность</Label>
                <Select value={form.position} onValueChange={v => set('position', v)}>
                  <SelectTrigger><SelectValue placeholder="Должность" /></SelectTrigger>
                  <SelectContent>{POSITIONS.map(p => <SelectItem key={p.value} value={p.value}>{p.label}</SelectItem>)}</SelectContent>
                </Select>
              </div>
              <div className="flex items-center gap-3 pt-6">
                <Switch checked={form.is_self_employed} onCheckedChange={v => set('is_self_employed', v)} />
                <Label>Самозанятый (СЗ)</Label>
              </div>
            </div>
          </div>

          {/* Расчёт */}
          <div>
            <h3 className="text-xs font-semibold text-zinc-500 uppercase tracking-wide mb-3">Расчёт смены</h3>
            <div className="grid grid-cols-3 gap-4">
              <div className="space-y-1.5">
                <Label>Часов</Label>
                <Input type="number" value={form.hours} onChange={e => set('hours', e.target.value)} placeholder="8" />
              </div>
              <div className="space-y-1.5">
                <Label>Ставка сотруднику (₽/ч)</Label>
                <Input type="number" value={form.employee_rate} onChange={e => set('employee_rate', e.target.value)} />
              </div>
              <div className="space-y-1.5">
                <Label>Корректировка (±₽)</Label>
                <Input type="number" value={form.adjustment} onChange={e => set('adjustment', e.target.value)} placeholder="0" />
              </div>
              <div className="space-y-1.5">
                <Label>Доп. сумма сотруднику</Label>
                <Input type="number" value={form.extra_amount} onChange={e => set('extra_amount', e.target.value)} placeholder="0" />
              </div>
              <div className="space-y-1.5 col-span-2">
                <Label>Выплата сотруднику (итог)</Label>
                <Input type="number" value={form.employee_payout} onChange={e => set('employee_payout', e.target.value)} className="font-semibold" />
              </div>
              <div className="space-y-1.5">
                <Label>Ставка заказчику (₽/ч)</Label>
                <Input type="number" value={form.client_rate} onChange={e => set('client_rate', e.target.value)} />
              </div>
              <div className="space-y-1.5">
                <Label>Доп. сумма заказчику</Label>
                <Input type="number" value={form.client_extra} onChange={e => set('client_extra', e.target.value)} placeholder="0" />
              </div>
              <div className="space-y-1.5">
                <Label>Итого с заказчика</Label>
                <Input type="number" value={form.client_total} onChange={e => set('client_total', e.target.value)} className="font-semibold text-emerald-700" />
              </div>
              <div className="space-y-1.5">
                <Label>ЗП HR</Label>
                <Input type="number" value={form.hr_salary} onChange={e => set('hr_salary', e.target.value)} placeholder={String(suggestedHr)} />
              </div>
              {form.is_self_employed && (
                <div className="flex items-center gap-3 pt-6">
                  <Switch checked={form.tax_compensation_included} onCheckedChange={v => set('tax_compensation_included', v)} />
                  <Label className="text-sm">Компенсация налога СМЗ включена в выплату</Label>
                </div>
              )}
              {!form.is_self_employed && (
                <div className="space-y-1.5">
                  <Label>Комиссия вывода (₽)</Label>
                  <Input type="number" value={form.withdrawal_commission} onChange={e => set('withdrawal_commission', e.target.value)} placeholder="0" />
                </div>
              )}
              <div className="space-y-1.5">
                <Label>Прочие расходы (₽)</Label>
                <Input type="number" value={form.other_expenses} onChange={e => set('other_expenses', e.target.value)} placeholder="0" />
              </div>
            </div>

            {/* Автокалькулятор маржи — ТЗ v2.0 */}
            {(clientTotal > 0 || empPayout > 0) && (
              <>
                <div className="mt-4 grid grid-cols-4 gap-2">
                  <div className="bg-zinc-50 rounded-lg p-3 text-center">
                    <p className="text-[10px] text-zinc-400 uppercase">Выручка без НДС</p>
                    <p className="text-sm font-bold text-zinc-900 mt-0.5">{fmtMoney(finance.netAmount)}</p>
                  </div>
                  <div className="bg-red-50 rounded-lg p-3 text-center">
                    <p className="text-[10px] text-zinc-400 uppercase">ФОТ / Консоль</p>
                    <p className="text-sm font-bold text-red-600 mt-0.5">{fmtMoney(finance.laborCost)}</p>
                  </div>
                  <div className="bg-amber-50 rounded-lg p-3 text-center">
                    <p className="text-[10px] text-zinc-400 uppercase">НДС + УСН</p>
                    <p className="text-sm font-bold text-amber-600 mt-0.5">{fmtMoney(finance.vat + finance.usn)}</p>
                  </div>
                  <div className={`rounded-lg p-3 text-center ${margin >= 0 ? 'bg-emerald-50' : 'bg-red-50'}`}>
                    <p className="text-[10px] text-zinc-400 uppercase">Факт. маржа</p>
                    <p className={`text-sm font-bold mt-0.5 ${margin >= 0 ? 'text-emerald-700' : 'text-red-600'}`}>
                      {fmtMoney(margin)} <span className="text-xs font-normal">({marginPct}%)</span>
                    </p>
                  </div>
                </div>

                <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-zinc-500">
                  <span>HR по правилу: <b className="text-zinc-700">{fmtMoney(suggestedHr)}</b>
                    {form.legal_entity && !form.is_self_employed && (
                      <span className="text-zinc-400"> (доля СМЗ за месяц: {Math.round(monthSelfEmployedShare * 100)}%)</span>
                    )}
                  </span>
                  <span>· Фонд медкнижки: {fmtMoney(finance.medknizhka)}</span>
                  <span>· План маржи: {fmtMoney(finance.plannedMargin)}, отклонение: <b className={finance.deviation >= 0 ? 'text-emerald-600' : 'text-red-600'}>{fmtMoney(finance.deviation)}</b></span>
                </div>

                <div className={`mt-2 inline-flex items-center gap-1.5 px-2 py-1 rounded-full text-xs font-medium ${riskInfo.text}`}>
                  <span className={`w-1.5 h-1.5 rounded-full ${riskInfo.color}`} />
                  Риск: {riskInfo.label}{form.requires_paperwork ? ' · требует оформления' : ''}
                </div>
              </>
            )}
          </div>

          {/* Оплаты и оценка */}
          <div>
            <h3 className="text-xs font-semibold text-zinc-500 uppercase tracking-wide mb-3">Оплата и оценка</h3>
            <div className="grid grid-cols-3 gap-4">
              <div className="space-y-1.5">
                <Label>Оплата от заказчика</Label>
                <Select value={form.payment_status} onValueChange={v => set('payment_status', v)}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>{PAYMENT_STATUSES.map(s => <SelectItem key={s.value} value={s.value}>{s.label}</SelectItem>)}</SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label>Выплата сотруднику</Label>
                <Select value={form.payout_status} onValueChange={v => set('payout_status', v)}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>{PAYOUT_STATUSES.map(s => <SelectItem key={s.value} value={s.value}>{s.label}</SelectItem>)}</SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label>Оценка работы</Label>
                <Select value={String(form.rating)} onValueChange={v => set('rating', Number(v))}>
                  <SelectTrigger><SelectValue placeholder="Оценка" /></SelectTrigger>
                  <SelectContent>{RATINGS.map(r => <SelectItem key={r.value} value={String(r.value)}>{r.label}</SelectItem>)}</SelectContent>
                </Select>
              </div>
            </div>
          </div>

          {/* Риск-контроль — раздел 14 ТЗ v2.0 */}
          <div>
            <h3 className="text-xs font-semibold text-zinc-500 uppercase tracking-wide mb-3">Риск-контроль</h3>
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <Label>Уровень риска (если пусто — авто)</Label>
                <Select value={form.risk_level || 'auto'} onValueChange={v => set('risk_level', v === 'auto' ? '' : v)}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="auto">Авто: {RISK_LEVELS[suggestRiskLevel(form)].label}</SelectItem>
                    <SelectItem value="low">Низкий</SelectItem>
                    <SelectItem value="medium">Средний</SelectItem>
                    <SelectItem value="high">Высокий</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="flex items-center gap-3 pt-6">
                <Switch checked={form.requires_paperwork} onCheckedChange={v => set('requires_paperwork', v)} />
                <Label className="text-sm">Требует оформления</Label>
              </div>
              <div className="space-y-1.5 col-span-2">
                <Label>Причина риска</Label>
                <Input value={form.risk_reason} onChange={e => set('risk_reason', e.target.value)} placeholder="Например: оплата на карту физлица" />
              </div>
            </div>
          </div>

          <div className="space-y-1.5">
            <Label>Примечания</Label>
            <Textarea value={form.notes} onChange={e => set('notes', e.target.value)} rows={2} placeholder="Любые заметки..." />
          </div>

          <div className="flex justify-end gap-3 pt-2">
            <Button type="button" variant="outline" onClick={onClose}>Отмена</Button>
            <Button type="submit" disabled={saveMutation.isPending}>
              {saveMutation.isPending ? 'Сохранение...' : isEdit ? 'Сохранить' : isDuplicate ? 'Создать копию' : 'Добавить'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
