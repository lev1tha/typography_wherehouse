import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useSearchParams } from "react-router-dom";

import api from "../../api/api.js";
import { apiError } from "../../api/errors.js";
import { useAuth } from "../../auth/AuthContext.jsx";
import ClientPicker from "../../components/ClientPicker.jsx";
import Field, { focusFirstInvalid } from "../../components/Field.jsx";
import GiveChangeModal from "../../components/GiveChangeModal.jsx";
import Icon from "../../components/Icon.jsx";
import LoadError from "../../components/LoadError.jsx";
import Modal from "../../components/Modal.jsx";
import PrintDocs from "../../components/PrintDocs.jsx";
import PrintQuote from "../../components/PrintQuote.jsx";
import QuotesModal from "../../components/QuotesModal.jsx";
import ShelfPicker, { shelfAvailable } from "../../components/ShelfPicker.jsx";
import { PaymentBadge } from "../../components/StatusBadge.jsx";
import { useUI } from "../../components/UIProvider.jsx";
import { clearCheckoutDraft, loadCheckoutDraft, saveCheckoutDraft } from "../../utils/draft.js";
import { useIdempotency } from "../../utils/idempotency.js";
import { isCanceled, useLatest } from "../../utils/latest.js";
import { areaOf } from "../../utils/area.js";
import { itemTitle } from "../../utils/itemLabel.js";
import { formatDate, formatMoney, formatNumber } from "../../utils/format.js";
import { applyRules, lineRuled, receiptRuled, rulesLabel } from "../../utils/pricingRules.js";

// Цену округляем ВВЕРХ до целого сома (решение заказчика), как на бэкенде
// (TransactionItem.line_total). Эпсилон гасит float-шум, чтобы целое не «прыгало».
const ceilSom = (v) => Math.max(0, Math.ceil((Number(v) || 0) - 1e-6));
// Сумма целыми сомами с разрядами — как в чеках и печатных формах.
const somFmt = (n) => formatMoney(n);
// Количество без хвоста нулей: 1.230 → 1.23, 2.000 → 2.
const trimQty = (n) => String(+Number(n || 0).toFixed(3));
// Площадь всех деталей позиции: ширина × длина × число деталей, округление ОДИН
// раз на итоге — так её считает сервер (12 × 0.33×0.37 это 1.465, а не 12 × 0.122).
const partsArea = (w, l, parts) =>
  Number(parts) > 1
    ? Math.round(Number(w) * Number(l) * Number(parts) * 1000 + 1e-7) / 1000
    : areaOf(w, l);

// Ступень опта для количества — как `Material.piece_price_for_qty` на сервере
// (Q-3): ступени «от N — цена» плюс пара «опт / опт от»; берётся ступень с
// самым большим достигнутым порогом. null — опт не включился.
function wholesaleStep({ wholesale_price, wholesale_min_qty, tiers }, qty) {
  const steps = (tiers || [])
    .map((s) => [Number(s.min_qty), Number(s.price)])
    .filter(([min, price]) => min > 0 && price > 0);
  if (Number(wholesale_price) > 0 && Number(wholesale_min_qty) > 0)
    steps.push([Number(wholesale_min_qty), Number(wholesale_price)]);
  const reached = steps.filter(([min]) => Number(qty) >= min);
  if (!reached.length) return null;
  const [min, price] = reached.reduce((a, b) => (b[0] > a[0] ? b : a));
  return { min, price };
}
// Ближайшая недостигнутая ступень — подсказка «опт от N».
function nextWholesaleStep({ wholesale_price, wholesale_min_qty, tiers }, qty) {
  const steps = (tiers || []).map((s) => [Number(s.min_qty), Number(s.price)]);
  if (Number(wholesale_price) > 0 && Number(wholesale_min_qty) > 0)
    steps.push([Number(wholesale_min_qty), Number(wholesale_price)]);
  const ahead = steps.filter(([min, price]) => min > 0 && price > 0 && Number(qty) < min);
  if (!ahead.length) return null;
  const [min, price] = ahead.reduce((a, b) => (b[0] < a[0] ? b : a));
  return { min, price };
}
const lineStep = (line) =>
  line.mode === "PIECE"
    ? wholesaleStep(
        { wholesale_price: line.wholesale_price, wholesale_min_qty: line.wholesale_min_qty, tiers: line.wholesale_tiers },
        line.qty
      )
    : null;
// Whole-sheet line where the wholesale price is in effect (qty reached the min).
function isWholesale(line) {
  return !!lineStep(line);
}
// Per-unit price of a cart line (for simple lines).
function unitPrice(line) {
  // Цена ЗА ЕДИНИЦУ, а не сумма строки: `lineTotal` домножит её на `lineQty`
  // (у рулона это длина). Вернуть отсюда полную сумму значит умножить длину
  // дважды — 1.5 м по 1000 давали 2 250 вместо 1 500.
  if (line.kind === "material-metre") return Number(line.price);
  // Рулон по кв.м изделия (CALC-10): цена за кв.м × площадь изделия.
  if (line.kind === "material-roll-area") return Number(line.price);
  if (line.kind === "material" || line.kind === "material-area") {
    const step = lineStep(line);
    if (step) return step.price;
    return Number(line.price);
  }
  return Number(line.unit_price); // per-piece (exterior) or fixed service
}
// Quantity that price multiplies by (area-material bills by area).
function lineQty(line) {
  if (line.kind === "material-metre") return Number(line.length);
  return line.kind === "material-area" || line.kind === "material-roll-area" ? Number(line.area) : line.qty;
}
// Строки чека, на которые сервер разложит позицию кассы: сумма до округления и
// чья это строка (услуга — с минимумом, материал — без). Резка = 2 строки в
// чеке (работа + материал), каждая округляется вверх отдельно — как на бэкенде.
function lineParts(line) {
  const svc = (id) => ({ service: true, serviceId: id });
  if (line.kind === "cutting") {
    return [
      { raw: Number(line.rate) * Number(line.runM || 0), ...svc(line.serviceId) },
      { raw: Number(line.materialPrice) * Number(line.area || 0), service: false },
    ];
  }
  // Работа реза на целом листе (без материала по площади): пог.м × ставка.
  // Резка материала КЛИЕНТА: только работа — цена резки × сколько отрезано.
  if (line.kind === "cut-work" || line.kind === "cut-own")
    return [{ raw: Number(line.rate) * Number(line.runM || 0), ...svc(line.serviceId) }];
  // Гравировка: площадь × цена за кв.м, материала в строке нет.
  // Проходы умножают ставку: три прохода стоят втрое.
  if (line.kind === "engraving")
    return [{ raw: Number(line.rate) * Number(line.passes || 1) * Number(line.area || 0), ...svc(line.serviceId) }];
  // Отходы: цена × количество В ВЫБРАННОЙ МЕРКЕ (кв.м, пог.м или штуки).
  if (line.kind === "waste") return [{ raw: Number(line.rate) * Number(line.amount || 0), ...svc(line.serviceId) }];
  if (line.kind === "service") return [{ raw: unitPrice(line) * lineQty(line), ...svc(line.id) }];
  return [{ raw: unitPrice(line) * lineQty(line), service: false }];
}
// Сумма позиции по каталогу — без правил прайса.
function lineTotal(line) {
  return lineParts(line).reduce((sum, p) => sum + ceilSom(p.raw), 0);
}
// Сумма позиции по правилам прайса заказа — тот же порядок, что на сервере
// (`sales/pricing_rules.py`): расчёт → минимум (только услуги, при цене > 0)
// → ×(1+срочность) → ×(1−скидка) → вверх до сома, построчно. Итог считает
// сервер; здесь — честный предпросмотр для кассира.
function ruledTotal(line, rules) {
  // Кусок с полки (D-202): цену назвали за кусок — правила прайса к ней не
  // применяются (так же считает сервер).
  if (!rules || line.leftoverId) return lineTotal(line);
  return lineParts(line).reduce(
    (sum, p) =>
      sum +
      applyRules(p.raw, {
        minimum: p.service ? rules.minFor(p.serviceId) : 0,
        urgency: rules.urgency,
        discount: rules.discount,
      }),
    0
  );
}

// Сегодня в формате YYYY-MM-DD по МЕСТНОЙ дате: toISOString() отдаёт UTC и в
// Бишкеке вечером показывал бы завтрашний день.
const todayStr = () => new Date().toLocaleDateString("sv-SE");

// Четыре способа продать материал по кв.м — так их называет заказчик.
// Раньше вкладок было две («отрезать кусок» и «весь лист»), и в первую из них
// были свалены три разных случая: фигурный рез, обычный рез и продажа площади
// без реза. Отличались они только тем, что мастер вписывал (или не вписывал) в
// поле погонных метров, — то есть не отличались ничем, что видно в кассе.
//   CURVE — фигурный рез: длину кривой вводит мастер;
//   SIDE  — обычный рез: в работу идёт ОДНА сторона, «Длина»;
//   SQM   — только материал по площади, работы реза нет;
//   PIECE — лист/рулон целиком по цене за штуку.
const MODES = ["SIDE", "CURVE", "SQM", "PIECE"];
// Режимы, где материал считается по площади куска (нужны ширина и длина).
const AREA_MODES = ["SIDE", "CURVE", "SQM"];
// Режимы с работой реза.
const CUT_MODES = ["SIDE", "CURVE"];

// Длина реза в погонных метрах для режима. У обычного реза она НЕ вводится:
// это одна сторона куска — та, что вписана в «Длину».
function runMetersFor(cut) {
  if (cut.mode === "SIDE") return Number(cut.length) || 0;
  if (cut.mode === "CURVE") return Number(cut.running_meters) || 0;
  return 0;
}

/** Строки прошлого заказа → строки корзины: «сделать как в прошлый раз».
 *
 * Состав берём из чека, а ЦЕНЫ — сегодняшние из каталога. Повтор прошлогоднего
 * заказа по прошлогодним ценам — это продажа в убыток, о которой никто не
 * узнает; кассир видит итог до оформления и всегда может его поправить.
 *
 * Резка лежит в чеке ДВУМЯ строками — работа (в ней и размеры куска) и сразу
 * за ней материал по площади. Их склеиваем обратно в одну строку кассы: иначе
 * в корзине окажутся две половинки одной позиции, и убрать её целиком нельзя.
 */
function cartFromReceipt(items, materials, services, t) {
  const matById = Object.fromEntries(materials.map((m) => [String(m.id), m]));
  const svcById = Object.fromEntries(services.map((s) => [String(s.id), s]));
  const sqmPrice = (m) => Number(m.sqm_price ?? m.price_per_sqm ?? m.price_per_unit ?? 0);
  // Цена — сегодняшняя, но НЕ ноль: ставка реза может быть не проставлена в
  // каталоге (её вводили руками в момент продажи), и «повторить» тихо отдало
  // бы работу даром. Нет сегодняшней цены — берём ту, по которой продали.
  // «Та, по которой продали» — цена ДО правил прайса (`catalog_price`):
  // скидку и срочность прошлого заказа повтор не наследует, правила берутся
  // сегодняшние (скидка клиента, переключатель «Срочно»). У строк, проданных
  // до правил, `catalog_price` пуст — тогда их цена и есть цена.
  const lastPrice = (item) => Number(item.catalog_price ?? item.price_per_item) || 0;
  const priceOrLast = (current, item) => Number(current) || lastPrice(item);
  // Цена взята из старого чека, потому что в каталоге её нет: на сервер она
  // уходит ЯВНО (иначе сервер отклонит неявный ноль каталога), и админ видит
  // её как правленную руками — так и есть.
  const fromLast = (current, item) => !Number(current) && lastPrice(item) > 0;
  const lines = [];
  const used = new Set();
  let skipped = 0;

  items.forEach((it, i) => {
    if (used.has(i)) return;
    const qty = Number(it.quantity) || 0;

    if (it.type === "SERVICE") {
      const s = it.service ? svcById[String(it.service)] : null;
      if (!s) return void skipped++;
      // Резка материала КЛИЕНТА: строка работы без материала. Цена — та, что
      // назвали в прошлый раз: каталожной у чужого материала нет. Проверяем
      // ДО склейки с парным материалом — соседняя строка чека к ней не
      // относится.
      if (it.own_material && s.uses_running_meter) {
        lines.push({
          key: `CO${s.id}-${i}`, kind: "cut-own", serviceId: s.id, name: s.name,
          machine: s.machine_display || "",
          rate: lastPrice(it), runM: qty, note: it.note || "", qty: 1,
        });
        return;
      }
      // Гравировка: площадь × цена за кв.м, материала в строке нет. Цена —
      // сегодняшняя из каталога, а если её там нет — та, по которой продали.
      if (s.kind === "ENGRAVING") {
        // Проходы и детали переносим как были; ставка в корзине — за ОДИН проход.
        const passes = Number(it.passes) || 1;
        lines.push({
          key: `E${s.id}-${i}`, kind: "engraving", serviceId: s.id, name: s.name,
          width: Number(it.width) || 0, length: Number(it.length) || 0, area: qty,
          parts: Number(it.parts_count) || 1, passes,
          rate: Number(s.rate_flat) || lastPrice(it) / passes, note: it.note || "",
          // Ставка из старого чека (в каталоге её нет) уходит явно; каталожная —
          // нет: договорную клиента сервер подставит сам.
          rateEdited: !(Number(s.rate_flat) > 0),
          ownMaterial: !!it.own_material, qty: 1,
        });
        return;
      }
      // Отходы: мерку берём с прошлой строки (`sale_mode`) — «Отходы × 2»
      // без неё не отличить: 2 кв.м обрезка листа или 2 метра рулона.
      if (s.kind === "WASTE") {
        // Кусок с полки уже продан — повторять нечего (D-201).
        if (it.leftover) return void skipped++;
        const mode = it.sale_mode || "SQM";
        const catalogue =
          mode === "METER" ? s.rate_per_pm : mode === "PIECE" ? s.rate_per_piece : s.rate_flat;
        lines.push({
          key: `W${s.id}-${i}`, kind: "waste", serviceId: s.id, name: s.name,
          mode, width: Number(it.width) || 0, length: Number(it.length) || 0,
          amount: qty, rate: priceOrLast(catalogue, it), note: it.note || "", qty: 1,
        });
        return;
      }
      // Парный материал — следующая строка чека: сервер пишет их подряд.
      const next = items[i + 1];
      const pair =
        next && next.type === "MATERIAL" && next.sale_mode !== "PIECE" && next.material
          ? next
          : null;
      const m = pair ? matById[String(pair.material)] : null;
      if (pair && !m) return void skipped++;

      if (s.uses_area && m) {
        used.add(i + 1);
        // Ставка: своя у станка, иначе с материала. Так же её выбирает сервер.
        const rate = priceOrLast(
          s.uses_running_meter ? s.rate_per_pm || m.cut_rate_per_pm : s.rate_flat,
          it
        );
        const parts = Number(it.parts_count) || 1;
        lines.push({
          key: `C${m.id}-${i}`, kind: "cutting",
          serviceId: s.id, name: s.name,
          materialId: m.id, materialName: m.name,
          materialPrice: priceOrLast(sqmPrice(m), pair),
          materialPriceEdited: fromLast(sqmPrice(m), pair),
          rate,
          rateEdited: fromLast(s.uses_running_meter ? s.rate_per_pm || m.cut_rate_per_pm : s.rate_flat, it),
          width: Number(it.width) || 0, length: Number(it.length) || 0,
          // runM — длина реза на ВСЕ детали, runMOne — на одну (она уходит на сервер).
          area: Number(pair.quantity) || 0, runM: qty, runMOne: +(qty / parts).toFixed(2),
          parts, rm: !!s.uses_running_meter, qty: 1,
        });
        return;
      }
      // Работа реза без материала по площади (режут лист целиком или чужой
      // материал): только пог.м × ставка.
      if (s.uses_running_meter) {
        // Из чего резали. У строки работы своего материала НЕТ (в базе она его
        // не хранит — и не должна: отчёты относят резку к товарной строке
        // чека), поэтому берём материал соседней строки этого же чека — так же,
        // как это делает отчёт по материалам. Без этого подпись при повторе
        // обрывалась: «Ставка реза 45 × 4.9 пог.м · » и пустота после точки.
        const own = it.material ? matById[String(it.material)] : null;
        const sibling = items.find(
          (x) => x.type === "MATERIAL" && x.material && matById[String(x.material)]
        );
        const cutMat = own || (sibling ? matById[String(sibling.material)] : null);
        lines.push({
          key: `CW${s.id}-${i}`, kind: "cut-work",
          serviceId: s.id, name: s.name,
          materialId: it.material || null, materialName: cutMat?.name || "",
          rate: priceOrLast(s.rate_per_pm, it), rateEdited: fromLast(s.rate_per_pm, it), runM: qty, qty: 1,
        });
        return;
      }
      // Обычная услуга по прейскуранту: цена берётся из каталога, а если в
      // прошлый раз её вписали руками (по договорённости), — та же вписанная.
      lines.push({
        key: `S${s.id}`, kind: "service", id: s.id, name: s.name,
        unit_price: it.price_is_manual
          ? lastPrice(it)
          : priceOrLast(s.uses_pieces ? s.rate_per_piece : s.base_price, it),
        priceEdited: !!it.price_is_manual,
        staff_sets_rate: !!s.staff_sets_rate,
        qty: qty || 1,
      });
      return;
    }

    // Материала больше нет в каталоге (удалён или скрыт) — не подставляем
    // молча: кассир должен знать, что позиция выпала.
    const m = it.material ? matById[String(it.material)] : null;
    if (!m || qty <= 0) return void skipped++;

    // Рулон — только длиной. Раньше METER-строка проваливалась в «материал по
    // площади»: 1 пог.м становился 1 кв.м по цене за кв.м, которой у рулона
    // нет, — повтор продавал рулон за 0 сом и списывал не ту площадь. Строку
    // старого чека, где рулон продан не метрами (или материал с тех пор стал
    // рулоном), повторить нечем — сервер её отклонит, поэтому пропускаем вслух.
    if (m.sells_by_metre) {
      // Рулон по кв.м изделия (CALC-10): размеры изделия — те же, цена за кв.м —
      // сегодняшняя. Цены за кв.м у рулона больше нет — повторить нечем.
      if (it.roll_area && it.sale_mode === "SQM") {
        const w = Number(it.width) || 0;
        const len = Number(it.length) || 0;
        if (!(Number(m.price_per_sqm) > 0) || !(w > 0) || !(len > 0)) return void skipped++;
        lines.push({
          key: `MR${m.id}-${i}`, kind: "material-roll-area", id: m.id, name: m.name,
          price: Number(m.price_per_sqm), priceEdited: false,
          width: w, length: len, area: areaOf(w, len), qty: 1,
          rollId: null, rollName: "",
        });
        return;
      }
      if (it.sale_mode !== "METER") return void skipped++;
      lines.push({
        key: `MM${m.id}-${i}`, kind: "material-metre", id: m.id, name: m.name,
        price: priceOrLast(m.price_per_pm, it), priceEdited: fromLast(m.price_per_pm, it),
        length: qty, qty: 1,
        // Рулон не переносим: тот, из которого резали в прошлый раз, мог
        // кончиться; сервер возьмёт початый (FIFO). Ширина изделия — та же:
        // это свойство самой работы, а не рулона.
        rollId: null, rollName: "", usedWidth: Number(it.used_width) || null,
      });
      return;
    }
    if (it.sale_mode === "METER") return void skipped++;

    if (it.sale_mode === "PIECE") {
      lines.push({
        key: `M${m.id}-PIECE`, kind: "material", id: m.id, name: m.name,
        price: priceOrLast(m.piece_price || m.price_per_unit, it), mode: "PIECE", qty,
        priceEdited: fromLast(m.piece_price || m.price_per_unit, it),
        unitWord: t((m.intake_form || "SHEET") === "ROLL" ? "warehouse.unitRoll" : "warehouse.unitSheet"),
        wholesale_price: Number(m.wholesale_price || 0),
        wholesale_min_qty: Number(m.wholesale_min_qty || 0),
        wholesale_tiers: m.price_tiers || [],
      });
      return;
    }
    // Штучный материал (крепёж, клей) — обычная строка по количеству.
    if (!m.is_roll_material) {
      lines.push({
        key: `M${m.id}`, kind: "material", id: m.id, name: m.name,
        price: priceOrLast(m.price_per_unit, it), priceEdited: fromLast(m.price_per_unit, it), qty,
      });
      return;
    }
    lines.push({
      key: `MA${m.id}-${i}`, kind: "material-area", id: m.id, name: m.name,
      price: priceOrLast(sqmPrice(m), it), priceEdited: fromLast(sqmPrice(m), it),
      width: Number(it.width) || 0, length: Number(it.length) || 0,
      area: qty, qty: 1,
    });
  });

  return { lines, skipped };
}

// Корзина кассы → позиции запроса `checkout` / `preview` / КП. Одна функция на
// все три: цена, которую показывает предпросмотр сервера, и цена оформления
// считаются из одних и тех же позиций.
//
// Новое (2026-10-10): `parts_count` (деталей, шт) и `passes` (проходы) —
// размеры `width`×`length` и `running_meters` уходят ПО ОДНОЙ детали, сервер
// умножает на число деталей сам и округляет один раз; `cut_rate` у услуги «по
// договорённости» (монтаж, буквы) — цена за единицу, вписанная в кассе.
function cartToItems(cart, isAdmin) {
  return cart.map((l) => withExecutor(l, lineToItem(l, isAdmin)));
}

// Строки-работы, у которых бывает исполнитель (волна 2): отходы — не работа.
const WORK_KINDS = ["cutting", "cut-work", "cut-own", "engraving", "service"];
const workServiceId = (l) => (l.kind === "service" ? l.id : l.serviceId);

// Исполнитель уходит только у строки работы и только выбранный: пусто — сервер
// разберёт выработку по-старому (учётка кассира, станок).
function withExecutor(l, item) {
  return WORK_KINDS.includes(l.kind) && l.executor ? { ...item, executor: Number(l.executor) } : item;
}

function lineToItem(l, isAdmin) {
  const partsArg = Number(l.parts) > 1 ? { parts_count: Number(l.parts) } : {};
  const passesArg = Number(l.passes) > 1 ? { passes: Number(l.passes) } : {};
  if (l.kind === "material")
    return {
      type: "MATERIAL", material: l.id, quantity: l.qty, mode: l.mode || "SQM",
      // Пачка листа уходит тем же полем, что и рулон: на сервере это одна
      // и та же партия (Roll), просто формы разные.
      ...(l.lotId ? { roll: l.lotId } : {}),
      // Цену шлём, только если админ правил её руками. Иначе сервер сам
      // решит, розничная тут цена или оптовая (опт включается от количества).
      ...(isAdmin && l.priceEdited ? { material_price: l.price } : {}),
    };
  if (l.kind === "material-metre")
    // Режим шлём ЯВНО: сервер его не угадывает, иначе площадь и длина
    // молча поменялись бы местами.
    return {
      type: "MATERIAL", material: l.id, quantity: l.length, mode: "METER",
      ...(l.rollId ? { roll: l.rollId } : {}),
      ...(l.usedWidth ? { used_width: l.usedWidth } : {}),
      // Цену шлём, только если админ её правил (или её нет в каталоге и
      // взята из прошлого чека). Нетронутая — сервер берёт каталог сам, а
      // пустой каталог отклоняет: неявный ноль — ошибка ввода, явный
      // (вписанный) ноль — подарок.
      ...(isAdmin && l.priceEdited ? { material_price: l.price } : {}),
    };
  if (l.kind === "material-roll-area")
    // Рулон по кв.м изделия (CALC-10): размеры изделия, площадь считает сервер;
    // со склада уходит вся ширина рулона × длина.
    return {
      type: "MATERIAL", material: l.id, mode: "SQM", width: l.width, length: l.length,
      ...(l.rollId ? { roll: l.rollId } : {}),
      ...(isAdmin && l.priceEdited ? { material_price: l.price } : {}),
    };
  if (l.kind === "material-area")
    return {
      type: "MATERIAL", material: l.id, quantity: l.area, mode: "SQM",
      ...(l.lotId ? { roll: l.lotId } : {}),
      ...(isAdmin && l.priceEdited ? { material_price: l.price } : {}),
    };
  if (l.kind === "cutting")
    return {
      type: "SERVICE", service: l.serviceId, material: l.materialId,
      width: l.width, length: l.length,
      // Длина реза уходит ПО ОДНОЙ детали (деталей сервер умножит сам). У
      // внутреннего монтажа длины реза нет — поле не шлём, сервер его
      // отклонит как лишнее.
      ...(l.rm === false ? {} : { running_meters: l.runMOne ?? l.runM }),
      ...partsArg,
      ...(l.lotId ? { roll: l.lotId } : {}),
      ...(isAdmin && l.materialPriceEdited ? { material_price: l.materialPrice } : {}),
      ...(isAdmin && l.rateEdited ? { cut_rate: l.rate } : {}),
    };
  if (l.kind === "cut-work")
    // Материал передаём (для ставки реза), но без размеров → площадь 0 →
    // бэкенд создаёт только строку работы, без материала по площади.
    return {
      type: "SERVICE", service: l.serviceId, material: l.materialId,
      running_meters: l.runM,
      ...(isAdmin && l.rateEdited ? { cut_rate: l.rate } : {}),
    };
  if (l.kind === "cut-own")
    // Материал клиента: цену шлём ВСЕГДА — она видна и правится у всех,
    // каталожной у чужого материала нет. Сервер это разрешает только
    // с флагом `own_material`.
    return {
      type: "SERVICE", service: l.serviceId, own_material: true,
      running_meters: l.runM, cut_rate: l.rate, note: l.note || "",
    };
  if (l.kind === "waste" && l.leftoverId)
    // Кусок с полки остатков (D-201): сколько кусков и цена за кусок — своя.
    return {
      type: "SERVICE", service: l.serviceId, leftover: l.leftoverId,
      quantity: l.amount, cut_rate: l.rate, note: l.note || "",
    };
  if (l.kind === "waste")
    // Отходы: мерка — ЯВНО (сервер её не угадывает), цена — всегда своя.
    // Площадь шлём размерами, если их называли: так она сойдётся с тем,
    // что мерили рулеткой.
    return {
      type: "SERVICE", service: l.serviceId, mode: l.mode,
      ...(l.mode === "SQM" && l.width && l.length
        ? { width: l.width, length: l.length }
        : { quantity: l.amount }),
      cut_rate: l.rate, note: l.note || "",
    };
  if (l.kind === "engraving")
    // Гравировка: цена за кв.м правится всеми, но уходит на сервер, только если
    // её поменяли руками (перепроверка 10.10, S1 №1): нетронутую — договорную
    // клиента или каталожную — сервер подставит сам, и строка не станет
    // «ценой вручную».
    return {
      type: "SERVICE", service: l.serviceId, width: l.width, length: l.length,
      ...(l.rateEdited ? { cut_rate: l.rate } : {}), note: l.note || "",
      ...partsArg,
      ...passesArg,
      ...(l.ownMaterial ? { own_material: true } : {}),
    };
  // Услуга за штуку или фикс (монтаж, буквы, «Прочее»): цену по договорённости
  // вписывают в кассе — админ у любой, складовщик там, где это разрешено
  // услуге. Нетронутая цена уходит без `cut_rate`: сервер берёт каталог.
  return {
    type: "SERVICE", service: l.id, quantity: l.qty,
    ...(l.priceEdited ? { cut_rate: l.unit_price } : {}),
  };
}

export default function Checkout() {
  const { t } = useTranslation();
  const { isAdmin, user } = useAuth();
  const { toast, confirm } = useUI();
  // ?repeat=<id> — «повторить заказ» из «Чеков» или карточки клиента.
  const [searchParams, setSearchParams] = useSearchParams();

  // Черновик корзины из localStorage (волна 2): собранный чек переживает уход на
  // другой экран, F5, закрытие вкладки, пропавшую связь и выход по истёкшей
  // сессии. Читаем ОДИН раз при монтировании;
  // чужой черновик (другой пользователь на той же вкладке) не берём.
  const uid = user?.id ?? user?.username ?? null;
  const draftRef = useRef(undefined);
  if (draftRef.current === undefined) {
    const d = loadCheckoutDraft();
    draftRef.current = d && d.user === uid && d.cart.length ? d : null;
  }
  const draft = draftRef.current;
  const idem = useIdempotency();
  const nextMatches = useLatest();

  const [materials, setMaterials] = useState([]);
  const [services, setServices] = useState([]);
  // Каталог не загрузился — касса без товаров не «пустая», а сломанная.
  const [catalogError, setCatalogError] = useState(false);
  const [cart, setCart] = useState(draft?.cart || []);
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState("");
  const [paymentMethod, setPaymentMethod] = useState(draft?.paymentMethod || "CASH");
  const [prepay, setPrepay] = useState(draft?.prepay || "");
  // «Вся сумма» — не число, а намерение: сервер сам зачтёт ровно итог чека
  // (`pay_full`). Касса не должна угадывать сумму, которую посчитает сервер:
  // расхождение округлений в сом превращалось в фантомный долг.
  const [payFull, setPayFull] = useState(!!draft?.payFull);
  const [orderTitle, setOrderTitle] = useState(draft?.orderTitle || ""); // наименование заказа
  const [titleHints, setTitleHints] = useState([]); // ранее использованные
  // Дата заказа: по умолчанию сегодня, админ может поставить прошедшую.
  const [orderDate, setOrderDate] = useState(
    isAdmin && draft?.orderDate && draft.orderDate <= todayStr() ? draft.orderDate : todayStr
  );
  const [client, setClient] = useState(
    draft?.client || { type: "PHYSICAL", full_name: "", company_name: "", phone: "" }
  );
  const [clientId, setClientId] = useState(draft?.clientId || null);
  // Невыданная сдача выбранного клиента и решение кассира: зачесть её в этот
  // заказ или нет. Раньше сдача просто лежала на прошлом чеке и в новом заказе
  // не участвовала никак — её приходилось выдавать на руки и тут же принимать
  // обратно. По умолчанию зачитываем: это то, чего ждёт и клиент, и касса.
  const [clientChange, setClientChange] = useState(0);
  const [useChange, setUseChange] = useState(true);
  // Долг клиента по прошлым заказам и решение кассира: берём ли деньги за него
  // сейчас. Зеркало сдачи, но галочка ВЫКЛЮЧЕНА по умолчанию: сдача — деньги
  // цеха, а долг — деньги клиента, и решает он, платить ли сегодня.
  const [clientDebt, setClientDebt] = useState(0);
  const [payDebt, setPayDebt] = useState(false);
  // Аванс клиента (волна 2, D-93): деньги «на будущие работы» уже в кассе.
  // Галочка «зачесть аванс» включена по умолчанию, если аванс есть.
  const [clientAdvance, setClientAdvance] = useState(0);
  const [useAdvance, setUseAdvance] = useState(true);
  const [referredBy, setReferredBy] = useState(draft?.referredBy || "");
  const [matches, setMatches] = useState([]);
  // Подсказка «найден клиент»: какая строка выбрана стрелками (-1 — никакая).
  const [matchIdx, setMatchIdx] = useState(-1);
  const [receipt, setReceipt] = useState(null);
  // Кто был в чеке (имя и телефон на момент оформления) — для окна «Чек №…».
  const [receiptClient, setReceiptClient] = useState(null);
  const [printing, setPrinting] = useState(null);
  const [givingChange, setGivingChange] = useState(null);
  const [error, setError] = useState("");
  // Ошибки ввода рядом с полями: {name, phone, prepay}.
  const [fieldErr, setFieldErr] = useState({});
  const [busy, setBusy] = useState(false);
  const [cut, setCut] = useState(null); // unified material / service config modal
  // Правила прайса (CALC-01, CLI-02): минимум строки и наценка за срочность —
  // из настроек цен; скидка — из карточки клиента. 0 — правило выключено.
  const [pricingRules, setPricingRules] = useState({ min_line_amount: 0, urgency_percent: 0 });
  const [isUrgent, setIsUrgent] = useState(!!draft?.isUrgent);
  const [clientDiscount, setClientDiscount] = useState(0);
  // Своя скидка на этот заказ — только у админа (снять или поменять). null —
  // берётся скидка клиента; складовщик её только применяет.
  const [discountOverride, setDiscountOverride] = useState(isAdmin ? draft?.discountOverride ?? null : null);
  // Ответ сервера на расчёт корзины (`/receipts/preview/`): итог по правилам,
  // предупреждения и — админу — себестоимость и маржа до оформления.
  const [preview, setPreview] = useState(null);
  const [previewErr, setPreviewErr] = useState("");
  // Отказ предпросмотра из-за нехватки склада (RU-N20): «Оформить» закрыто,
  // пока это сообщение на экране.
  const [previewShort, setPreviewShort] = useState(false);
  const nextPreview = useLatest();
  // Имя покупателя для заказа в долг без карточки клиента.
  const [buyerName, setBuyerName] = useState("");
  // Гарантия / переделка за счёт цеха (админ): исходный заказ, причина, виновник.
  const NO_WARRANTY = { on: false, orderNo: "", orderId: null, reason: "", culprit: "", lookup: "" };
  const [warranty, setWarranty] = useState(NO_WARRANTY);
  // Коммерческие предложения: окно списка, КП в печати, КП, из которого собран заказ.
  const [quotesOpen, setQuotesOpen] = useState(false);
  // Исполнители работ (волна 2): работающие сотрудники и «я» — сотрудник
  // учётки кассира. null — список ещё не пришёл (умолчание не ставим).
  const [executors, setExecutors] = useState(null);
  const [execMe, setExecMe] = useState(null);
  const [quotePrint, setQuotePrint] = useState(null);
  const [quoteId, setQuoteId] = useState(null);

  function loadCatalog() {
    setCatalogError(false);
    // page_size обязателен: без него приходит первая страница из 25 материалов
    // (PAGE_SIZE в настройках). В кассе не было видно остальной номенклатуры, а
    // выпадашка «категория» собиралась по этим же 25 — и половины категорий в
    // ней просто не существовало.
    // Сбой каталога не прячем: пустая касса без единого объяснения похожа на
    // «товаров нет», а на деле не ответил сервер.
    Promise.all([
      api.get("/warehouse/materials/", { params: { ordering: "name", page_size: 500 } }),
      api.get("/services/services/"),
    ])
      .then(([m, sv]) => {
        setMaterials(m.data.results);
        setServices(sv.data.results);
      })
      .catch((e) => {
        setCatalogError(true);
        toast(apiError(e, t("common.loadFailed")), "error");
      });
  }

  useEffect(() => {
    loadCatalog();
    api.get("/services/rules/").then((r) => setPricingRules(r.data)).catch(() => {});
    // Подсказки по названию заказа — как живой поиск клиента, чтобы повторные
    // работы назывались одинаково, а не «вывеска», «Вывеска», «вывеска2».
    api.get("/sales/receipts/titles/").then((r) => setTitleHints(r.data)).catch(() => {});
    api.get("/staff/employees/executors/")
      .then((r) => {
        setExecutors(r.data.employees || []);
        setExecMe(r.data.me ?? null);
      })
      .catch(() => setExecutors([]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Исполнитель по умолчанию — сотрудник учётки кассира, иначе единственный
  // сотрудник со станком услуги. Ставится один раз новой строке работы
  // (`executor === undefined`); выбранное или снятое руками не трогаем.
  useEffect(() => {
    if (!executors || !executors.length || !services.length) return;
    if (!cart.some((l) => WORK_KINDS.includes(l.kind) && l.executor === undefined)) return;
    const byMachine = (machine) => {
      const same = executors.filter((e) => machine && e.default_machine === machine);
      return same.length === 1 ? same[0].id : null;
    };
    setCart((c) =>
      c.map((l) => {
        if (!WORK_KINDS.includes(l.kind) || l.executor !== undefined) return l;
        const svc = services.find((x) => x.id === workServiceId(l));
        return { ...l, executor: execMe ?? byMachine(svc?.machine) ?? null };
      })
    );
  }, [cart, executors, execMe, services]);

  function setLineExecutor(key, value) {
    setCart((c) => c.map((l) => (l.key === key ? { ...l, executor: value ? Number(value) : null } : l)));
  }

  // Корзина — в localStorage при любом изменении: см. utils/draft.js. Пустая
  // касса черновика не держит (после оформления и после «Очистить» он исчезает).
  useEffect(() => {
    const empty = !cart.length && !orderTitle && !client.phone && !client.full_name && !client.company_name;
    if (empty) return clearCheckoutDraft();
    saveCheckoutDraft({
      user: uid, cart, orderTitle, client, clientId, paymentMethod, prepay, payFull, referredBy, orderDate,
      isUrgent, discountOverride,
    });
  }, [cart, orderTitle, client, clientId, paymentMethod, prepay, payFull, referredBy, orderDate, uid,
      isUrgent, discountOverride]);

  useEffect(() => {
    if (draft) toast(t("checkout.draftRestored", { n: draft.cart.length }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Повтор заказа: состав прошлого чека перекладывается в корзину. Ждём, пока
  // подгрузятся каталог и услуги — по ним берутся сегодняшние цены. Параметр
  // из адреса убираем сразу, чтобы перезагрузка страницы не задвоила корзину.
  const repeatId = searchParams.get("repeat");
  useEffect(() => {
    if (!repeatId || !materials.length || !services.length) return;
    api
      .get(`/sales/receipts/${repeatId}/`)
      .then((r) => {
        const src = (r.data.items || []).filter((i) => !i.is_returned);
        const { lines, skipped } = cartFromReceipt(src, materials, services, t);
        if (!lines.length) {
          toast(t("checkout.repeatEmpty"), "error");
          return;
        }
        setCart(lines);
        if (r.data.title) setOrderTitle(r.data.title);
        if (r.data.client) {
          setClientId(r.data.client);
          api
            .get(`/clients/clients/${r.data.client}/`)
            .then((c) =>
              setClient({
                type: c.data.type,
                full_name: c.data.full_name || "",
                company_name: c.data.company_name || "",
                phone: c.data.phone || "",
              })
            )
            .catch(() => {});
        }
        toast(
          skipped
            ? t("checkout.repeatedPartly", { n: lines.length, skipped })
            : t("checkout.repeated", { n: lines.length })
        );
      })
      .catch(() => toast(t("common.error"), "error"))
      .finally(() => {
        const next = new URLSearchParams(searchParams);
        next.delete("repeat");
        setSearchParams(next, { replace: true });
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repeatId, materials.length, services.length]);

  // Сдача выбранного клиента. Спрашиваем сервер, а не берём из списка: клиент
  // мог получить её на руки в соседнем окне, а список в кассе живёт до
  // перезагрузки страницы.
  useEffect(() => {
    if (!clientId) {
      setClientChange(0);
      setClientDebt(0);
      setPayDebt(false);
      setClientDiscount(0);
      setClientAdvance(0);
      return;
    }
    api
      .get(`/clients/clients/${clientId}/`)
      .then((r) => {
        setClientChange(Number(r.data.change_due) || 0);
        setClientDebt(Number(r.data.debt) || 0);
        setClientDiscount(Number(r.data.discount_percent) || 0);
        setClientAdvance(Number(r.data.advance_balance) || 0);
        setUseAdvance(true);
        setPayDebt(false);
      })
      .catch(() => { setClientChange(0); setClientDebt(0); setClientDiscount(0); setClientAdvance(0); });
  }, [clientId]);

  // Договорные цены выбранного клиента (перепроверка 10.10, S1 №1): окно
  // позиции подставляет ДЕЙСТВУЮЩУЮ цену — договорную, если она есть, иначе
  // каталожную. На сервер цена уходит, только если её поменяли руками.
  const [contracts, setContracts] = useState([]);
  useEffect(() => {
    if (!clientId) {
      setContracts([]);
      return undefined;
    }
    let alive = true;
    api
      .get("/clients/client-prices/", { params: { client: clientId } })
      .then((r) => alive && setContracts(Array.isArray(r.data) ? r.data : r.data.results || []))
      .catch(() => alive && setContracts([]));
    return () => {
      alive = false;
    };
  }, [clientId]);
  // Договорная ставка работы: «услуга + материал», потом «услуга»; null — нет.
  const contractRate = (serviceId, materialId = null) => {
    const hit = (m) => contracts.find((c) => String(c.service) === String(serviceId) && String(c.material ?? "") === String(m ?? ""));
    const row = (materialId != null && hit(materialId)) || hit(null);
    return row ? Number(row.price) : null;
  };
  // Договорная цена материала в единице продажи (SQM / PIECE / METER); null — нет.
  const contractMaterial = (materialId, mode) => {
    const row = contracts.find((c) => c.service == null && String(c.material) === String(materialId) && c.sale_mode === mode);
    return row ? Number(row.price) : null;
  };

  useEffect(() => {
    // Живой поиск клиента по ИМЕНИ (ФИО или название компании), не по телефону.
    const name = (client.type === "OSOO" ? client.company_name : client.full_name) || "";
    if (name.trim().length < 2 || clientId) {
      // Запрос, ушедший раньше выбора клиента, не должен вернуть подсказку
      // после того, как клиент уже выбран: отменяем его.
      nextMatches();
      setMatches([]);
      return;
    }
    const id = setTimeout(() => {
      api
        .get("/clients/clients/", { params: { search: name.trim(), page_size: 5 }, signal: nextMatches() })
        .then((r) => {
          setMatches(r.data.results.slice(0, 5));
          setMatchIdx(-1);
        })
        .catch((e) => {
          if (!isCanceled(e)) setMatches([]);
        });
    }, 250);
    return () => clearTimeout(id);
  }, [client.full_name, client.company_name, client.type, clientId]);

  const products = useMemo(() => {
    // «Только резка» — плитка без материала (2026-09-04, просьба владельца):
    // клиент принёс своё, цех режет и берёт только за работу. Есть, пока в
    // каталоге есть хоть одна услуга резки: без неё резать нечем.
    const ownCut = services.some((s) => s.uses_running_meter && s.is_active !== false)
      ? [{
          key: "OWNCUT", kind: "own-cut", serviceKind: "CUTTING", id: 0,
          name: t("checkout.ownCutTile"), category: t("checkout.ownCutTag"),
        }]
      : [];
    const svc = services
      .filter((s) => s.is_active !== false && !s.uses_running_meter)
      .map((s) => ({
      key: `S${s.id}`,
      kind: "service",
      serviceKind: s.kind,
      uses_area: s.uses_area,
      uses_material: s.uses_material,
      uses_pieces: s.uses_pieces,
      // Отходы: мерку выбирают в окне, поэтому ставок у плитки три.
      uses_free_measure: s.uses_free_measure,
      // Цену этой услуги в кассе вписывает и складовщик (гравировка, отходы
      // или флаг «по договорённости» в «Ценах и услугах»).
      staff_sets_rate: !!s.staff_sets_rate,
      id: s.id,
      name: s.name,
      category: t(`serviceKind.${s.kind}`),
      base_price: Number(s.base_price),
      rate_flat: Number(s.rate_flat),
      rate_per_pm: Number(s.rate_per_pm),
      rate_per_piece: Number(s.rate_per_piece),
    }));
    const mat = materials.map((m) => ({
      key: `M${m.id}`,
      kind: "material",
      id: m.id,
      name: m.name,
      // Поля `category` у материала больше нет — номенклатура разобрана на
      // поля, и его заменил ТИП из справочника (Акрил, Форекс, Оргстекло).
      // Фильтр в кассе всё это время подставлял `undefined`: выпадашка была с
      // одним пустым пунктом, а React ругался на key={undefined}.
      category: m.type_name || "",
      price: Number(m.price_per_unit),
      sqm_price: Number(m.sqm_price ?? m.price_per_sqm ?? 0),
      piece_price: Number(m.piece_price ?? 0),
      piece_area: Number(m.piece_area ?? 0),
      cut_rate_per_pm: Number(m.cut_rate_per_pm ?? 0),
      is_roll_material: m.is_roll_material,
      intake_form: m.intake_form || "SHEET",
      unit: m.unit,
      quantity: Number(m.quantity ?? 0),
      is_below_critical: !!m.is_below_critical,
      sheets_remaining: m.sheets_remaining != null ? Number(m.sheets_remaining) : null,
      // Рулон: цена и остаток у него в ПОГОННЫХ метрах. Без этих полей плитка
      // показывала «0 сом/кв.м» (у рулона `price_per_sqm` законно нулевой) и
      // остаток в квадратах, которые владелец в уме делит на ширину.
      sells_by_metre: !!m.sells_by_metre,
      price_per_pm: Number(m.price_per_pm ?? 0),
      // Вторая цена рулона — за кв.м изделия (CALC-10); пусто — только метры.
      price_per_sqm: Number(m.price_per_sqm ?? 0),
      sells_roll_by_area: !!m.sells_roll_by_area,
      metres_remaining: m.metres_remaining != null ? Number(m.metres_remaining) : null,
    }));
    return [...ownCut, ...svc, ...mat];
  }, [materials, services, t]);

  // Партии рулонных материалов: мастеру надо знать, какой физический рулон он
  // режет. «Остаток 2.9 м» — это не один рулон, а початый на 0.9 и целый на 2.0.
  const [rolls, setRolls] = useState([]);
  useEffect(() => {
    api
      .get("/warehouse/rolls/", { params: { page_size: 500 } })
      .then((r) => setRolls((r.data.results ?? r.data).filter((x) => Number(x.remaining_area) > 0)))
      .catch(() => setRolls([]));
  }, [materials.length]);

  // Материалы к площадной услуге (внутренний монтаж) — лист или кусок по кв.м.
  // Рулон сюда не идёт: у него нет цены за кв.м, строка материала ушла бы за 0,
  // и сервер такую услугу отклоняет; метры рулона — отдельной строкой.
  const areaMaterials = materials.filter((m) => m.is_roll_material && !m.sells_by_metre);
  const categories = [...new Set(materials.map((m) => m.type_name).filter(Boolean))].sort();
  // Услуги резки — по одной на станок (ЧПУ, лазер). Работа считается по
  // погонному метру; ставку берём у станка, а если у него своей нет — у
  // материала (так было до разделения на станки).
  const MACHINE_ORDER = { CNC: 0, LASER: 1 };
  const cuttingServices = useMemo(
    () =>
      services
        .filter((s) => s.uses_running_meter && s.is_active !== false)
        .sort((a, b) => (MACHINE_ORDER[a.machine] ?? 9) - (MACHINE_ORDER[b.machine] ?? 9)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [services]
  );
  const cuttingService = cuttingServices[0];

  const rateFor = (svc, mat) =>
    String(Number(svc?.rate_per_pm) || Number(mat?.cut_rate_per_pm) || 0);
  const svcById = (id) => cuttingServices.find((s) => s.id === Number(id)) || cuttingService;

  const visibleProducts = products.filter((p) => {
    if (search && !p.name.toLowerCase().includes(search.toLowerCase())) return false;
    if (category) return p.kind === "material" && p.category === category;
    return true;
  });

  // Правила прайса заказа для предпросмотра: тот же порядок, что на сервере.
  const urgencyPct = Number(pricingRules.urgency_percent) || 0;
  const urgentOn = isUrgent && urgencyPct > 0;
  const overrideOn = isAdmin && discountOverride !== null && discountOverride !== "";
  const discountPct = overrideOn
    ? Math.min(100, Math.max(0, Number(discountOverride) || 0))
    : clientDiscount;
  const rules = useMemo(() => {
    const globalMin = Number(pricingRules.min_line_amount) || 0;
    const svcMin = new Map(services.map((sv) => [sv.id, sv.min_line_amount]));
    return {
      urgency: urgentOn ? urgencyPct : 0,
      discount: discountPct,
      minFor: (id) => {
        const own = svcMin.get(Number(id));
        return own === null || own === undefined ? globalMin : Number(own) || 0;
      },
    };
  }, [pricingRules, services, urgentOn, urgencyPct, discountPct]);
  // По каталогу (до правил) и по правилам — «каталог → итог» в корзине.
  const localCatalogTotal = useMemo(() => cart.reduce((s, l) => s + lineTotal(l), 0), [cart]);
  const localTotal = useMemo(() => cart.reduce((s, l) => s + ruledTotal(l, rules), 0), [cart, rules]);
  // Итог считает СЕРВЕР: режим минимума («деталь» / «заказ»), округление «итог
  // заказа одной формулой», матрица ставок и коэффициент толщины живут там, а
  // не в кассе. Пока ответ не пришёл (или корзина изменилась) — своя прикидка.
  const previewBody = useMemo(() => {
    if (!cart.length) return null;
    const body = { payment_method: "CASH", pay_full: true, items: cartToItems(cart, isAdmin) };
    if (urgentOn) body.is_urgent = true;
    if (overrideOn) body.discount_percent = discountPct;
    if (clientId) body.client_id = clientId;
    // Телефон набран без выбора из подсказки (Q-4): заказ ляжет на того, чей
    // это номер, — пусть и предпросмотр считает его скидку и договорные цены.
    // Сервер в предпросмотре никого не заводит, только ищет по номеру.
    else if (client.phone) body.client = { type: client.type, full_name: client.full_name, company_name: client.company_name, phone: client.phone };
    // Заказ из КП: сервер считает его по ценам КП (в срок и того же состава) или
    // предупреждает «было / сейчас».
    if (quoteId) body.quote_id = quoteId;
    if (isAdmin && warranty.on) {
      body.is_warranty = true;
      body.warranty_reason = warranty.reason.trim() || "—";
      if (warranty.orderId) body.warranty_of = warranty.orderId;
    }
    return body;
  }, [cart, isAdmin, urgentOn, overrideOn, discountPct, clientId, client.type, client.full_name, client.company_name, client.phone, quoteId, warranty.on, warranty.reason, warranty.orderId]);
  const previewKey = previewBody ? JSON.stringify(previewBody) : "";
  const fresh = !!preview && preview.key === previewKey;
  const catalogTotal = fresh ? Number(preview.data.catalog_total) : localCatalogTotal;
  const total = fresh ? Number(preview.data.total_price) : localTotal;
  const rulesChangeTotal = total !== catalogTotal;
  // Клиент, которого сервер нашёл по набранному телефону (Q-4).
  const phoneClient = fresh && !clientId && preview.data.client ? preview.data : null;

  // Расчёт корзины на сервере — с задержкой, чтобы не дёргать его на каждую
  // цифру. Ничего не сохраняется: это тот же расчёт, что при оформлении, но
  // транзакция откатывается.
  useEffect(() => {
    if (!previewBody) {
      nextPreview();
      setPreview(null);
      setPreviewErr("");
      setPreviewShort(false);
      return undefined;
    }
    const id = setTimeout(() => {
      api
        .post("/sales/receipts/preview/", previewBody, { signal: nextPreview() })
        .then((r) => {
          setPreview({ key: previewKey, data: r.data });
          setPreviewErr("");
          setPreviewShort(false);
        })
        .catch((e) => {
          if (isCanceled(e)) return;
          setPreview(null);
          // Причина отказа до оформления: размеры, ставка, остаток — как её
          // потом назвал бы «Оформить», только раньше.
          setPreviewErr(apiError(e, ""));
          setPreviewShort(e?.response?.data?.code === "stock_short");
        });
    }, 450);
    return () => clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previewKey]);

  // Маржа каждой позиции корзины (админ, бухгалтер): строки ответа сервера идут
  // в порядке корзины, и только рез раскладывается на две (работа + материал).
  // Не сошлось число строк — построчную маржу не показываем, итоговая остаётся.
  // Строки чека сервера по позициям корзины (Q-3). Сервер помечает каждую
  // строку номером позиции запроса (`position`): резка раскладывается на работу
  // и материал, материал бывает не всегда. Не у каждой позиции нашлась строка
  // (старый сервер, другой состав) — построчно не показываем, остаётся прикидка.
  const serverGroups = useMemo(() => {
    if (!fresh || !Array.isArray(preview.data.items)) return null;
    const groups = cart.map(() => []);
    for (const it of preview.data.items) {
      if (it.position == null || !groups[it.position]) return null;
      groups[it.position].push(it);
    }
    return groups.every((g) => g.length) ? groups : null;
  }, [fresh, preview, cart]);
  // Сумма позиции корзины — та, что ляжет в чек: минимум «деталь» / «заказ»,
  // округление итога, ступени опта, договорные цены и скидка (которая на них не
  // действует) — всё по серверу. Сумма строк = «Итого».
  const lineServer = useMemo(() => {
    if (!serverGroups) return null;
    return serverGroups.map((group) => {
      const total = group.reduce((sum, it) => sum + Number(it.line_total || 0), 0);
      const catalog = group.reduce((sum, it) => sum + Number(it.catalog_total ?? it.line_total ?? 0), 0);
      return { total, catalog, min: group.some((it) => it.min_applied) };
    });
  }, [serverGroups]);
  const lineShown = (l, i) =>
    lineServer ? lineServer[i] : { total: ruledTotal(l, rules), catalog: lineTotal(l) };

  const lineMargins = useMemo(() => {
    if (!serverGroups || preview.data.margin == null) return null;
    return serverGroups.map((group) => {
      const sold = group.reduce((sum, it) => sum + Number(it.line_total || 0), 0);
      const cost = group.reduce((sum, it) => sum + Number(it.cost_total || 0), 0);
      return { sold, cost, margin: sold - cost, pct: sold > 0 ? Math.round(((sold - cost) / sold) * 100) : 0 };
    });
  }, [serverGroups, preview]);

  // Ставка работы для пары «станок × материал» — у сервера: матрица ставок,
  // ставка станка или материала и коэффициент по толщине (CALC-02, CALC-05).
  // Вписанную руками ставку (`cutRateEdited`) не трогаем.
  // Договорная ставка клиента — тоже у сервера (`client`): окно подставляет
  // действующую ставку, и нетронутая она на сервер не уходит.
  const rateKey =
    cut && cut.material && !cut.service && !cut.ownCut && cut.cutServiceId && cut.material.is_roll_material
      ? `${cut.cutServiceId}:${cut.material.id}:${clientId || ""}`
      : "";
  useEffect(() => {
    if (!rateKey) return undefined;
    const [sid, mid, cid] = rateKey.split(":");
    let alive = true;
    api
      .get("/services/rate/", { params: { service: sid, material: mid, ...(cid ? { client: cid } : {}) } })
      .then((r) => {
        if (!alive) return;
        setCut((c) =>
          c && !c.cutRateEdited && c.material && String(c.material.id) === mid && String(c.cutServiceId) === sid
            ? { ...c, cutRate: String(r.data.rate), rateSource: r.data.source, rateCoef: r.data.coefficient }
            : c
        );
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [rateKey]);

  // То же для монтажа по кв.м (Q-5): ставка услуги для выбранного материала —
  // матрица, коэффициент толщины, договорная. Вписанную руками не трогаем.
  const installRateKey =
    cut && cut.service && cut.service.uses_area && !cut.service.uses_running_meter &&
    !cut.engraving && !cut.waste && cut.materialId
      ? `${cut.service.id}:${cut.materialId}:${clientId || ""}`
      : "";
  useEffect(() => {
    if (!installRateKey) return undefined;
    const [sid, mid, cid] = installRateKey.split(":");
    let alive = true;
    api
      .get("/services/rate/", { params: { service: sid, material: mid, ...(cid ? { client: cid } : {}) } })
      .then((r) => {
        if (!alive) return;
        setCut((c) =>
          c && c.service && !c.cutRateEdited && String(c.service.id) === sid && String(c.materialId) === mid
            ? { ...c, cutRate: String(r.data.rate) }
            : c
        );
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [installRateKey]);

  // Шлюз оплаты — заглушка: «Онлайн» вести некуда, кнопка скрыта (CLI-09).
  // Черновик мог сохранить этот способ раньше — возвращаем наличные.
  useEffect(() => {
    if (pricingRules.online_payments_enabled === false && paymentMethod === "ONLINE") setPaymentMethod("CASH");
  }, [pricingRules.online_payments_enabled, paymentMethod]);
  // Сработал ли минимум хоть у одной строки — для подписи «каталог → итог».
  const minHit = useMemo(
    () =>
      cart.some((l) =>
        lineParts(l).some((p) => {
          const min = p.service ? rules.minFor(p.serviceId) : 0;
          return min > 0 && p.raw > 0 && p.raw < min;
        })
      ),
    [cart, rules]
  );
  // Сколько сдачи уйдёт в этот заказ и сколько после этого брать деньгами.
  // Сдача не может закрыть больше, чем стоит заказ: остаток так и лежит
  // сдачей — «зачли 1 500 из 4 000» это нормальная ситуация, а не ошибка.
  const appliedChange = useChange && clientChange > 0 ? Math.min(clientChange, total) : 0;
  // Долг НЕ уменьшается сдачей: сдача закрывает этот заказ, а долг — прошлые.
  const debtNow = payDebt && clientDebt > 0 ? clientDebt : 0;
  // Аванс — после сдачи и тоже только на остаток заказа (так считает сервер).
  const appliedAdvance =
    useAdvance && clientAdvance > 0 ? Math.min(clientAdvance, Math.max(0, total - appliedChange)) : 0;
  const toPay = Math.max(0, total - appliedChange - appliedAdvance);
  // Сколько денег кассир берёт с клиента сейчас: заказ после зачёта плюс долг.
  const cashNow = toPay + debtNow;
  // От чего считать «долг» и «сдачу» под полем: без погашения — от заказа,
  // с погашением — от заказа и долга вместе (в поле вписывают всё принесённое).
  const owedNow = cashNow;

  // Remaining stock shown on EVERY material card during a sale: quantity in its
  // unit, plus ≈ whole sheets when the material has a sheet area. Null for services.
  function stockLabel(p) {
    if (p.kind !== "material") return null;
    // Рулон меряют метрами — в них и показываем, без пересчёта в уме.
    if (p.sells_by_metre && p.metres_remaining != null) {
      return `${+p.metres_remaining.toFixed(2)} ${t("unit.METER")}`;
    }
    const qty = Number(p.quantity ?? 0);
    const unitLabel = t(`unit.${p.unit}`) || "";
    let text = `${+qty.toFixed(2)} ${unitLabel}`.trim();
    if (p.sheets_remaining != null)
      text += ` · ≈${Math.round(p.sheets_remaining)} ${t("warehouse.sheetsShort")}`;
    return text;
  }

  // Stock problem state for styling / badge / blocking: out of stock (qty ≤ 0)
  // vs low (≤ critical balance). Null when healthy or for services.
  function stockState(p) {
    if (p.kind !== "material") return null;
    const qty = Number(p.quantity ?? 0);
    const out = qty <= 0;
    const low = !out && p.is_below_critical;
    return out || low ? { out, low } : null;
  }

  function tapProduct(p) {
    setError("");
    if (stockState(p)?.out) return; // нет на складе — продажа заблокирована
    // Только резка — материал клиента: станок, сколько отрезано, цена резки
    // (её вписывает и складовщик: каталожной у чужого материала нет) и что
    // резали. Ставка станка, если она есть, подставляется как начальная.
    if (p.kind === "own-cut") {
      setCut({
        ownCut: true,
        cutServiceId: cuttingService?.id ?? "",
        cutRate: Number(cuttingService?.rate_per_pm) > 0 ? String(cuttingService.rate_per_pm) : "",
        running_meters: "", note: "",
      });
      return;
    }
    // Отходы: сначала мерка (кв.м / пог.м / шт), потом количество и цена.
    // Мерка обязательна, потому что отходы бывают от любого товара: от листа
    // их меряют квадратами, от рулона — метрами, от штучного — штуками.
    if (p.kind === "service" && p.uses_free_measure) {
      setCut({
        service: p, waste: true, mode: "SQM",
        width: "", length: "", amount: "",
        rate: p.rate_flat > 0 ? String(p.rate_flat) : "", note: "",
      });
      return;
    }
    // Гравировка: площадь × цена за кв.м, материала в строке нет. Цену за
    // кв.м правят по заказу — и админ, и складовщик.
    if (p.kind === "service" && p.serviceKind === "ENGRAVING") {
      // Ставка — действующая: договорная клиента, иначе каталожная.
      const engRateNow = contractRate(p.id) ?? (p.rate_flat > 0 ? Number(p.rate_flat) : null);
      setCut({
        service: p, engraving: true, width: "", length: "",
        rate: engRateNow != null ? String(engRateNow) : "", note: "", ownMaterial: false,
      });
      return;
    }
    if (p.kind === "material") {
      // Материал по кв.м → окно с четырьмя режимами продажи.
      if (p.is_roll_material) {
        const m = materials.find((x) => x.id === p.id) || p;
        setCut({
          material: m,
          // Обычный рез — самый частый случай, с него и открываемся.
          mode: "SIDE",
          width: "",
          length: "",
          running_meters: "",
          qty: "1",
          // Цена — действующая: договорная клиента, иначе каталожная.
          matPrice: String(contractMaterial(m.id, m.sells_by_metre ? "METER" : "SQM") ?? matSqm(m)),
          piecePrice: String(contractMaterial(m.id, "PIECE") ?? Number(m.piece_price || 0)),
          priceEdited: false,
          cutServiceId: cuttingService?.id ?? "",
          cutRate: rateFor(cuttingService, m),
        });
        return;
      }
      // ШТУЧНЫЙ материал тоже открывает окно (2026-08-27, просьба владельца):
      // раньше нажатие просто клало в чек одну штуку, и ни количество, ни
      // партию выбрать было негде — 200 саморезов набирались плюсиком, а из
      // какой поставки они уходят, касса не спрашивала вовсе.
      //
      // Режим тот же «штучный», что у целого листа: количество × цена за штуку,
      // опт включается сам, партия выбирается из непустых. Резки у него нет —
      // саморез не режут, — поэтому вкладок режимов окно не показывает.
      const m = materials.find((x) => x.id === p.id) || p;
      setCut({
        material: m,
        mode: "PIECE",
        qty: "1",
        piecePrice: String(Number(p.price || 0)),
        priceEdited: false,
        running_meters: "",
      });
      return;
    }
    if (p.uses_area) {
      // Interior install configurator (area × work rate + material).
      // Материал не предвыбираем (Q-5): первый в списке — случайный, и заказ
      // молча уезжал на чужой материал. Ставка — самой услуги за кв.м, а не
      // ставка реза материала за пог.м; точную (матрица, толщина, договорная)
      // подставит сервер, когда выберут материал.
      setCut({
        service: p,
        materialId: "",
        width: "",
        length: "",
        running_meters: "",
        matPrice: "",
        cutRate: String(contractRate(p.id) ?? Number(p.rate_flat || 0)),
      });
      return;
    }
    // Per-piece (exterior install) or fixed service → simple line with stepper.
    // Цена — действующая: договорная клиента, иначе каталожная (не «вручную»).
    const unit_price = contractRate(p.id) ?? (p.uses_pieces ? p.rate_per_piece : p.base_price);
    addOrInc({ ...p, unit_price });
  }

  // Кладёт позицию в корзину сразу с нужным количеством (Q-1: 0,5 кг — это
  // 0,5, а не «сначала 1, потом заменить»). Та же позиция ещё раз ПРИБАВЛЯЕТСЯ
  // (Q-2: 1 лист + 3 = 4), но только если партия и цена те же — иначе это
  // другая строка чека, и вторая цена или партия не должны теряться.
  function addOrInc(product, qty = 1) {
    const add = Number(qty) > 0 ? Number(qty) : 1;
    const same = (l) =>
      l.kind !== "cutting" &&
      (l.lotId ?? null) === (product.lotId ?? null) &&
      Number(l.price ?? l.unit_price ?? 0) === Number(product.price ?? product.unit_price ?? 0) &&
      !!l.priceEdited === !!product.priceEdited;
    setCart((prev) => {
      const kind = product.kind === "material" ? "material" : "service";
      const found = prev.find((l) => l.key === product.key && same(l));
      if (found) {
        // Сумма дробных без хвоста double: 0.1 + 0.2 → 0.3.
        const qtySum = (a) => Math.round((Number(a) + add) * 1000) / 1000;
        return prev.map((l) => (l === found ? { ...l, qty: qtySum(l.qty) } : l));
      }
      // Ключ уже занят строкой с другой ценой или партией — своя строка.
      const taken = prev.some((l) => l.key === product.key);
      const key = taken ? `${product.key}~${Date.now()}` : product.key;
      return [...prev, { ...product, key, kind, qty: add }];
    });
  }

  function matSqm(m) {
    // У РУЛОНА розничная цена живёт за погонный метр: `price_per_sqm` у него
    // законно нулевой, и подстановка «цены за кв.м» оставляла поле пустым —
    // итог 0, кнопка «Добавить» заблокирована, продать нечем.
    if (m?.sells_by_metre) return Number(m.price_per_pm ?? 0);
    return Number(m.sqm_price ?? m.price_per_sqm ?? m.price_per_unit ?? 0);
  }
  // Лист или рулон — как задано на самом материале. «Цена за лист» у плёнки,
  // которая приходит рулоном, отвечает не на тот вопрос.
  // Подпись рулона: маркировка, если её писали при приёмке, иначе номер. Плюс
  // остаток и почём он куплен — мастер выбирает не «партию №8», а «тот, что
  // подороже, но целый».
  // Себестоимость метра — только админу (сервер складовщику её и не отдаёт):
  // в подписи рулона у складовщика остаются номер и остаток.
  const rollLabel = (r) =>
    `${r.code || `№${r.id}`} · ${r.metres_remaining} ${t("unit.METER")}` +
    (isAdmin && r.cost_per_pm != null
      ? ` · ${Math.round(Number(r.cost_per_pm))} ${t("checkout.perPieceShort", { unit: t("unit.METER") })}`
      : "");

  // Партия ЛИСТА: остаток считаем в листах — пачками их и считают на стеллаже.
  const sheetLotLabel = (r, m) => {
    // ШТУЧНАЯ партия: «площадь» в ней — это количество, а `cost_per_sqm` —
    // цена одной штуки. Делить их не на что, единицу берём у материала.
    if (r.form === "PIECE") {
      const unit = t(`unit.${m?.unit || "PIECE"}`);
      const left = `${Number(r.remaining_area)} ${unit}`;
      const cost = isAdmin && r.cost_per_sqm != null
        ? ` · ${Math.round(Number(r.cost_per_sqm))} ${t("checkout.perPieceShort", { unit })}`
        : "";
      return `${r.code || `№${r.id}`} · ${left}${cost}`;
    }
    const area = Number(m?.piece_area) || 0;
    const left = area ? `${(Number(r.remaining_area) / area).toFixed(2)} ${t("warehouse.unitSheetShort")}`
                      : `${r.remaining_area} ${t("unit.SQM")}`;
    const cost = isAdmin && r.cost_per_sqm != null && area
      ? ` · ${Math.round(Number(r.cost_per_sqm) * area)} ${t("checkout.perPieceShort", { unit: t("warehouse.unitSheet") })}`
      : "";
    return `${r.code || `№${r.id}`} · ${left}${cost}`;
  };

  const wholeUnitOf = (m) =>
    (m?.intake_form || "SHEET") === "ROLL" ? t("warehouse.unitRoll") : t("warehouse.unitSheet");

  function addCutting() {
    const matPrice = Number(cut.matPrice || 0); // overridable material price/кв.м

    // --- Только резка: материал клиента, одна строка работы ---
    if (cut.ownCut) {
      const svc = svcById(cut.cutServiceId);
      const runM = Number(cut.running_meters) || 0;
      const rate = Number(cut.cutRate) || 0;
      if (!svc || !(runM > 0) || !(rate > 0)) return;
      setCart((prev) => [...prev, {
        key: `CO${svc.id}-${prev.length}`, kind: "cut-own",
        serviceId: svc.id, name: svc.name || "Резка", machine: svc.machine_display || "",
        rate, runM, note: (cut.note || "").trim(), qty: 1,
      }]);
      setCut(null);
      return;
    }
    // --- Отходы: цена × количество в выбранной мерке ---
    if (cut.waste && cut.mode === "SHELF") {
      const lo = cut.leftover;
      const pieces = Number(cut.pieces) || 0;
      const rate = Number(cut.rate) || 0;
      if (!lo || addBlock) return;
      setCart((prev) => [...prev, {
        key: `WL${lo.id}-${prev.length}`, kind: "waste",
        serviceId: cut.service.id, name: cut.service.name, mode: "PIECE",
        leftoverId: lo.id, leftoverLabel: lo.label,
        width: 0, length: 0, amount: pieces, rate, note: (cut.note || "").trim(), qty: 1,
      }]);
      setCut(null);
      return;
    }
    if (cut.waste) {
      const amount = wasteAmount;
      const rate = Number(cut.rate) || 0;
      if (!(amount > 0) || !(rate > 0)) return;
      setCart((prev) => [...prev, {
        key: `W${cut.service.id}-${prev.length}`, kind: "waste",
        serviceId: cut.service.id, name: cut.service.name, mode: cut.mode,
        width: cut.mode === "SQM" ? Number(cut.width) || 0 : 0,
        length: cut.mode === "SQM" ? Number(cut.length) || 0 : 0,
        amount, rate, note: (cut.note || "").trim(), qty: 1,
      }]);
      setCut(null);
      return;
    }
    // --- Гравировка: площадь × цена за кв.м ---
    if (cut.engraving) {
      const w = Number(cut.width);
      const l = Number(cut.length);
      if (!w || !l) return;
      const rate = Number(cut.rate) || 0;
      if (!(rate > 0)) return;
      setCart((prev) => [...prev, {
        key: `E${cut.service.id}-${prev.length}`, kind: "engraving",
        serviceId: cut.service.id, name: cut.service.name,
        // Пустой каталог — ставку назвали в окне, она уходит явно.
        width: w, length: l, area: cutArea, rate,
        rateEdited: !!cut.rateEdited || !(Number(cut.service.rate_flat) > 0),
        parts: cutParts, passes: cutPasses,
        note: (cut.note || "").trim(), ownMaterial: !!cut.ownMaterial, qty: 1,
      }]);
      setCut(null);
      return;
    }

    // --- Окно материала: четыре режима продажи ---
    if (cut.material && !cut.service) {
      const m = cut.material;
      // Штучно: лист/рулон целиком.
      if (cut.mode === "PIECE") {
        const q = Number(String(cut.qty ?? "").replace(",", ".")) || 1;
        // Цену за штуку админ может перебить прямо в кассе. Пока он её не
        // трогал, шлём её на сервер НЕ ЯВНО — иначе оптовая цена, которую
        // сервер включает сам от нужного количества, была бы затёрта розничной.
        const edited = !!cut.priceEdited;
        // Договорная цена листа клиента (Q-3): окно уже показало её, строка
        // корзины должна прикидывать по ней же, а не по каталогу. Опт к
        // договорной не добавляется — она и есть цена этого клиента.
        const contractPiece = m.is_roll_material ? contractMaterial(m.id, "PIECE") : null;
        const hasContract = !edited && contractPiece != null;
        addOrInc({
          key: `M${m.id}-PIECE`, kind: "material", id: m.id, name: m.name,
          lotId: cutSheetLotPicked ? cutSheetLotPicked.id : null,
          lotName: cutSheetLotPicked ? (cutSheetLotPicked.code || `№${cutSheetLotPicked.id}`) : "",
          // У ЛИСТА цена целой штуки лежит в `piece_price`, у штучного
          // материала её там не бывает вовсе — там обычная розничная.
          price: edited
            ? Number(cut.piecePrice || 0)
            : hasContract
            ? Number(contractPiece)
            : Number((m.is_roll_material ? m.piece_price : m.price_per_unit) || 0),
          mode: "PIECE",
          priceEdited: edited,
          unitWord: m.is_roll_material ? wholeUnitOf(m) : t(`unit.${m.unit || "PIECE"}`),
          wholesale_price: edited || hasContract ? 0 : Number(m.wholesale_price || 0),
          wholesale_min_qty: edited || hasContract ? 0 : Number(m.wholesale_min_qty || 0),
          // Ступени опта (Q-3): прикидка корзины берёт ту же ступень, что сервер.
          wholesale_tiers: edited || hasContract ? [] : m.price_tiers || [],
        }, q);
        // Целый лист тоже можно резать: отдельная строка работы (пог.м × ставка).
        const runM = Number(cut.running_meters) || 0;
        const pieceSvc = svcById(cut.cutServiceId);
        if (cut.pieceCut && pieceSvc && runM > 0) {
          setCart((prev) => [...prev, {
            key: `CW${m.id}-${prev.length}-${runM}`, kind: "cut-work",
            serviceId: pieceSvc.id, name: pieceSvc.name || "Резка",
            materialId: m.id, materialName: m.name,
            rate: Number(cut.cutRate || 0), rateEdited: !!cut.cutRateEdited, runM, qty: 1,
          }]);
        }
        setCut(null);
        return;
      }
      // Рулон: в корзину уходит ДЛИНА, ширину не спрашиваем — она постоянная.
      if (m.sells_by_metre) {
        const len = Number(cut.length);
        if (!len) return;
        if (cutRollByArea) {
          // Рулон по кв.м изделия (CALC-10): в корзину — размеры изделия.
          if (!(cutRollProdArea > 0)) return;
          setCart((prev) => [...prev, {
            key: `MR${m.id}-${prev.length}`, kind: "material-roll-area",
            id: m.id, name: m.name,
            price: cutRollSqmRate, priceEdited: !!cut.sqmPriceEdited,
            width: Number(cut.usedWidth), length: len, area: cutRollProdArea, qty: 1,
            rollId: cutRollPicked ? cutRollPicked.id : null,
            rollName: cutRollPicked ? (cutRollPicked.code || `№${cutRollPicked.id}`) : "",
          }]);
        } else {
          setCart((prev) => [...prev, {
            key: `MM${m.id}-${prev.length}`, kind: "material-metre",
            id: m.id, name: m.name,
            price: Number(cut.matPrice ?? m.price_per_pm) || 0,
            priceEdited: !!cut.priceEdited,
            length: len, qty: 1,
            rollId: cutRollPicked ? cutRollPicked.id : null,
            rollName: cutRollPicked ? (cutRollPicked.code || `№${cutRollPicked.id}`) : "",
            usedWidth: cutUsedWidth > 0 && cutUsedWidth < cutFullWidth ? cutUsedWidth : null,
          }]);
        }
        // Контурная резка по рулону — своей строкой работы, тем же путём, что
        // и рез целого листа: материал уходит в неё только ради ставки, без
        // размеров куска (иначе сервер посчитал бы рулон ещё и по площади).
        const rollRunM = Number(cut.running_meters) || 0;
        const rollSvc = svcById(cut.cutServiceId);
        if (cut.rollCut && rollSvc && rollRunM > 0) {
          setCart((prev) => [...prev, {
            key: `CW${m.id}-${prev.length}-${rollRunM}`, kind: "cut-work",
            serviceId: rollSvc.id, name: rollSvc.name || "Резка",
            materialId: m.id, materialName: m.name,
            rate: Number(cut.cutRate || 0), rateEdited: !!cut.cutRateEdited,
            runM: rollRunM, qty: 1,
          }]);
        }
        setCut(null);
        return;
      }
      const w = Number(cut.width);
      const l = Number(cut.length);
      if (!w || !l) return;
      // Площадь — как её посчитает и сохранит сервер (до 0.001, половина
      // вверх): иначе касса и чек расходились на сом.
      const area = cutArea;
      const runM = cutRunM;
      // «Квадратный метр» — материал по площади и всё: работы реза в этом
      // режиме нет. Так же ведём себя, если услуги резки нет в каталоге.
      if (cut.mode === "SQM" || !cuttingService) {
        setCart((prev) => [...prev, {
          key: `MA${m.id}-${prev.length}`, kind: "material-area",
          id: m.id, name: m.name, price: matPrice, priceEdited: !!cut.matPriceEdited,
          width: w, length: l, area, qty: 1,
          lotId: cutSheetLotPicked ? cutSheetLotPicked.id : null,
          lotName: cutSheetLotPicked ? (cutSheetLotPicked.code || `№${cutSheetLotPicked.id}`) : "",
        }]);
        setCut(null);
        return;
      }
      const areaSvc = svcById(cut.cutServiceId);
      setCart((prev) => [...prev, {
        key: `C${m.id}-${prev.length}`, kind: "cutting",
        serviceId: areaSvc.id, name: areaSvc.name || "Резка",
        lotId: cutSheetLotPicked ? cutSheetLotPicked.id : null,
        lotName: cutSheetLotPicked ? (cutSheetLotPicked.code || `№${cutSheetLotPicked.id}`) : "",
        materialId: m.id, materialName: m.name, materialPrice: matPrice,
        materialPriceEdited: !!cut.matPriceEdited,
        rate: Number(cut.cutRate || 0), rateEdited: !!cut.cutRateEdited,
        cutMode: cut.mode,
        // runM — длина реза на ВСЕ детали, runMOne — на одну: на сервер уходит
        // вторая, деталей он умножит сам.
        width: w, length: l, area, runM, runMOne: cutRunMOne, parts: cutParts, rm: true, qty: 1,
      }]);
      setCut(null);
      return;
    }

    // --- Service-tile path (interior install): area × rate + material ---
    const w = Number(cut.width);
    const l = Number(cut.length);
    if (!w || !l) return;
    const area = areaOf(cut.width, cut.length);
    const s = cut.service;
    const mat = materials.find((m) => m.id === Number(cut.materialId));
    if (!mat) return;
    setCart((prev) => [...prev, {
      key: `C${s.id}-${mat.id}-${prev.length}`, kind: "cutting",
      serviceId: s.id, name: s.name,
      materialId: mat.id, materialName: mat.name, materialPrice: matPrice,
      // Вписанные админом цена материала и ставка уходят на сервер (Q-5):
      // без флагов `lineToItem` их не отправлял, и в чек шёл каталог.
      materialPriceEdited: !!cut.matPriceEdited,
      rate: Number(cut.cutRate ?? s.rate_flat ?? 0), rateEdited: !!cut.cutRateEdited,
      width: w, length: l, area, runM: area, rm: false, qty: 1,
    }]);
    setCut(null);
  }

  function changeQty(key, delta) {
    setCart((prev) => prev.map((l) => (l.key === key ? { ...l, qty: l.qty + delta } : l)).filter((l) => l.qty > 0));
  }
  // Количество можно ВПИСАТЬ, а не только доклацать плюсом. 200 штук саморезов
  // это 200 нажатий, и на них уходит больше времени, чем на весь остальной чек.
  //
  // Пустую строку и ноль оставляем как есть, пока поле в работе: строка с нулём
  // отсеивается только по `changeQty` (там `.filter(qty > 0)`), а здесь человек
  // ещё печатает — стирать позицию из чека посреди набора нельзя. Дробные
  // разрешены: кг и литры продаются на весах.
  function setQty(key, raw) {
    const qty = raw === "" ? "" : Math.max(0, Number(String(raw).replace(",", ".")) || 0);
    setCart((prev) => prev.map((l) => (l.key === key ? { ...l, qty } : l)));
  }
  function removeLine(key) {
    setCart((prev) => prev.filter((l) => l.key !== key));
  }

  function pickClient(c) {
    setClientId(c.id);
    setClient({ type: c.type, full_name: c.full_name || "", company_name: c.company_name || "", phone: c.phone });
    // Другой клиент — другая скидка: своя скидка админа на прошлого не переносится.
    if (c.id !== clientId) setDiscountOverride(null);
    setMatches([]);
    setMatchIdx(-1);
    setFieldErr((e) => ({ ...e, name: undefined, phone: undefined }));
  }

  // Цена по договорённости у услуги за штуку или фикс (монтаж, буквы, «Прочее»).
  function setLinePrice(key, raw) {
    setCart((prev) =>
      prev.map((l) => (l.key === key ? { ...l, unit_price: raw, priceEdited: true } : l))
    );
  }

  // Исходный заказ гарантийной переделки: по номеру находим сам чек.
  async function findWarrantyOrder() {
    const no = String(warranty.orderNo).replace(/\D/g, "");
    if (!no) return setWarranty((w) => ({ ...w, orderId: null, lookup: "" }));
    try {
      const { data } = await api.get("/sales/receipts/", { params: { search: no, page_size: 5 } });
      const hit = (data.results || []).find((r) => String(r.order_number) === no);
      setWarranty((w) => ({
        ...w,
        orderId: hit ? hit.id : null,
        lookup: hit ? t("checkout2.warrantyFound", { name: hit.client_name || hit.title || "—" }) : t("checkout2.warrantyNotFound"),
      }));
    } catch {
      setWarranty((w) => ({ ...w, orderId: null, lookup: t("checkout2.warrantyNotFound") }));
    }
  }

  // Коммерческое предложение: те же позиции и правила прайса, но склад, долг и
  // выручку оно не трогает. Печатается сразу после сохранения.
  async function saveQuote() {
    setError("");
    if (!cart.length) return setError(t("checkout.emptyCart"));
    setBusy(true);
    try {
      const body = { items: cartToItems(cart, isAdmin) };
      if (orderTitle.trim()) body.title = orderTitle.trim();
      if (clientId) body.client_id = clientId;
      else {
        const nm = (client.type === "OSOO" ? client.company_name : client.full_name) || "";
        if (nm.trim()) body.client_name = nm.trim();
      }
      if (urgentOn) body.is_urgent = true;
      if (overrideOn) body.discount_percent = discountPct;
      const { data } = await api.post("/sales/quotes/", body);
      toast(t("checkout2.quoteSaved", { n: data.number }));
      setQuotePrint(data);
    } catch (e) {
      setError(apiError(e, t("common.error")));
    } finally {
      setBusy(false);
    }
  }

  // «Оформить заказ из КП»: позиции КП идут в корзину тем же кодом, что и
  // «Повторить заказ» (цены — сегодняшние), а оформление закроет само КП.
  function loadQuote(q) {
    const src = (q.items || []).filter((i) => !i.is_returned);
    const { lines, skipped } = cartFromReceipt(src, materials, services, t);
    if (!lines.length) {
      toast(t("checkout.repeatEmpty"), "error");
      return;
    }
    setCart(lines);
    setQuoteId(q.id);
    // Срочность КП переносится в заказ (сервер возьмёт её из КП, пока оно в срок).
    setIsUrgent(!!q.is_urgent);
    if (q.title) setOrderTitle(q.title);
    if (q.client) {
      setClientId(q.client);
      api
        .get(`/clients/clients/${q.client}/`)
        .then((c) =>
          setClient({
            type: c.data.type,
            full_name: c.data.full_name || "",
            company_name: c.data.company_name || "",
            phone: c.data.phone || "",
          })
        )
        .catch(() => {});
    } else if (q.client_name) {
      setClient((c) => ({ ...c, full_name: q.client_name }));
    }
    setQuotesOpen(false);
    toast(
      skipped
        ? t("checkout2.quoteLoadedPartly", { n: q.number, skipped })
        : q.is_expired
        ? t("checkout2.quoteLoadedExpired", { n: q.number })
        : t("checkout2.quoteLoaded", { n: q.number })
    );
  }

  // Очистить чек целиком: позиции, клиент, оплата. Спрашиваем — собранный на
  // десять позиций чек стирается одним нажатием.
  async function clearAll() {
    if (!(await confirm(t("checkout.clearConfirm")))) return;
    setCart([]);
    setClient({ type: "PHYSICAL", full_name: "", company_name: "", phone: "" });
    setClientId(null);
    setOrderTitle("");
    setReferredBy("");
    setPrepay("");
    setPayFull(false);
    setUseChange(true);
    setPayDebt(false);
    setIsUrgent(false);
    setDiscountOverride(null);
    setBuyerName("");
    setWarranty(NO_WARRANTY);
    setQuoteId(null);
    setMatches([]);
    setError("");
    setFieldErr({});
    idem.done();
    clearCheckoutDraft();
  }

  // Стрелки/Enter в подсказке «найден клиент» — поле имени остаётся в фокусе.
  function onNameKeyDown(e) {
    if (!matches.length) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setMatchIdx((i) => Math.min(i + 1, matches.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setMatchIdx((i) => Math.max(i - 1, 0));
    } else if (e.key === "Enter" && matchIdx >= 0) {
      e.preventDefault();
      pickClient(matches[matchIdx]);
    } else if (e.key === "Escape") {
      e.preventDefault();
      setMatches([]);
      setMatchIdx(-1);
    }
  }

  // `confirmed` — коды предупреждений, которые человек уже подтвердил: сервер
  // отвечает 409, пока сомнительный заказ (строка на 120 000, деталь больше
  // листа, долг выше лимита) не подтверждён, и ничего не создаёт.
  async function submit(confirmed = []) {
    setError("");
    setFieldErr({});
    if (!cart.length) return setError(t("checkout.emptyCart"));
    // Цена по договорённости стёрта и не вписана — на сервер ушла бы пустая строка.
    const noPrice = cart.find((l) => l.kind === "service" && l.priceEdited && !(Number(l.unit_price) >= 0 && l.unit_price !== ""));
    if (noPrice) return setError(t("checkout2.needPrice", { name: noPrice.name }));
    // Резка без длины реза — работа за ноль; сервер такой заказ отклонит, но
    // причину лучше назвать здесь, вместе со строкой, которую надо переделать.
    const noRunM = cart.find((l) => (l.kind === "cutting" || l.kind === "cut-work" || l.kind === "cut-own") && !(Number(l.runM) > 0));
    if (noRunM) return setError(t("checkout.runMetersRequiredCart", { name: noRunM.name }));
    // Гасить долг нечем, если не сказано, сколько принесли: пустое поле —
    // это «ничего не приняли», и долг из ничего не закрывается.
    // Ошибки ввода — рядом с полем (Field) и с фокусом на первом из них, а не
    // одной строкой внизу панели: касса длинная, и строку под кнопкой не видно.
    const bad = {};
    if (payDebt && debtNow > 0 && paymentMethod !== "ONLINE" && !payFull && !(Number(prepay) > 0))
      bad.prepay = t("checkout.payDebtNeedsAmount");
    if (!clientId && client.phone) {
      if (client.type === "PHYSICAL" && !client.full_name.trim()) bad.name = t("checkout.needName");
      if (client.type === "OSOO" && !client.company_name.trim()) bad.name = t("checkout.needCompany");
    }
    // Заказ в долг без клиента — только с именем покупателя: взыскать не с кого.
    const willOwe = !(isAdmin && warranty.on) && paymentMethod !== "ONLINE" && !payFull && Number(prepay || 0) < owedNow;
    if (willOwe && !clientId && !client.phone && !buyerName.trim()) bad.buyer = t("checkout2.buyerNeeded");
    if (isAdmin && warranty.on && !warranty.reason.trim()) bad.warrantyReason = t("checkout2.warrantyReasonNeeded");
    if (Object.keys(bad).length) {
      setFieldErr(bad);
      return focusFirstInvalid();
    }
    setBusy(true);
    const items = cartToItems(cart, isAdmin);
    const payload = { payment_method: paymentMethod, items };
    if (orderTitle.trim()) payload.title = orderTitle.trim();
    // Правила прайса: «Срочно» — только когда наценка задана; скидку шлёт
    // только админ, поменявший её на этот заказ, — иначе сервер сам возьмёт
    // скидку из карточки клиента.
    if (urgentOn) payload.is_urgent = true;
    if (overrideOn) payload.discount_percent = discountPct;
    // Дату шлём, только когда она не сегодняшняя: у складовщика этого поля нет,
    // и лишний параметр упёрся бы в проверку прав на пустом месте.
    if (isAdmin && orderDate && orderDate !== todayStr()) payload.order_date = orderDate;
    // Пустое поле = ничего не приняли, весь заказ уходит в долг. Раньше пустое
    // молча означало «оплачено полностью», и долг терялся.
    if (paymentMethod !== "ONLINE") {
      if (payFull) payload.pay_full = true;
      else payload.amount_paid = Math.max(0, Number(prepay) || 0);
      // Зачесть сдачу решает касса, а СКОЛЬКО зачесть — сервер: сдача могла
      // измениться, пока чек собирали, и своё число касса бы не угадала.
      if (useChange && clientChange > 0) payload.use_change = true;
      if (useAdvance && clientAdvance > 0) payload.use_advance = true;
      // Сумму долга считает сервер: он же собирает список заказов под погашение
      // ДО продажи, чтобы новый заказ не попал сам под себя.
      if (payDebt && clientDebt > 0) payload.pay_debt = true;
    }
    if (clientId) payload.client_id = clientId;
    else if (client.phone)
      payload.client = { ...client, ...(referredBy ? { referred_by: Number(referredBy) } : {}) };
    else if (buyerName.trim()) payload.buyer_name = buyerName.trim();
    if (quoteId) payload.quote_id = quoteId;
    if (isAdmin && warranty.on) {
      payload.is_warranty = true;
      payload.warranty_reason = warranty.reason.trim();
      if (warranty.culprit.trim()) payload.warranty_culprit = warranty.culprit.trim();
      if (warranty.orderId) payload.warranty_of = warranty.orderId;
    }
    if (confirmed.length) payload.confirmed_warnings = confirmed;
    let retryWith = null;
    try {
      // Один ключ на одну попытку одной и той же корзины: если ответ потерялся
      // (обрыв, таймаут), повторное «Оформить» уйдёт с ТЕМ ЖЕ ключом, и сервер
      // вернёт уже оформленный чек вместо второго.
      const key = idem.keyFor(JSON.stringify(payload));
      const { data } = await api.post("/sales/receipts/checkout/", payload, {
        headers: { "Idempotency-Key": key },
      });
      idem.done();
      clearCheckoutDraft();
      setReceiptClient(
        data.client_name || client.full_name || client.company_name || client.phone
          ? {
              name: data.client_name || (client.type === "OSOO" ? client.company_name : client.full_name) || "",
              phone: data.client_phone || client.phone || "",
            }
          : null
      );
      setReceipt(data);
      // Предупреждения сервера (например, у части позиций неизвестна
      // себестоимость) — тостом, который не гаснет сам: чек оформлен, но
      // человеку надо знать, что в нём не так.
      (data.warnings || []).forEach((w) => {
        const known =
          w.code === "cost_unknown"
            ? t("checkout.warnCostUnknown")
            : w.code === "below_cost"
            ? t("checkout.warnBelowCost", { name: w.name, sum: formatMoney(w.line_total) })
            : null;
        toast(known || w.message || w.code, "warning");
      });
      setCart([]);
      setClient({ type: "PHYSICAL", full_name: "", company_name: "", phone: "" });
      setClientId(null);
      setClientChange(0);
      setUseChange(true);
      setClientAdvance(0);
      setUseAdvance(true);
      setClientDebt(0);
      setPayDebt(false);
      setReferredBy("");
      setPrepay("");
      setPayFull(false);
      setOrderTitle("");
      setMatches([]);
      setIsUrgent(false);
      setDiscountOverride(null);
      setClientDiscount(0);
      setBuyerName("");
      setWarranty(NO_WARRANTY);
      setQuoteId(null);
      setPreview(null);
      // Дату НЕ сбрасываем: заказы задним числом заносят пачкой за один день,
      // и возврат на сегодня после каждой продажи заставлял бы вводить её снова.
    } catch (e) {
      idem.failed(e);
      // Сомнительный заказ: сервер ничего не создал и просит подтвердить.
      if (e.response?.status === 409 && e.response.data?.needs_confirmation) {
        const found = e.response.data.warnings || [];
        const ok = await confirm(
          `${found.map((w) => w.message).join("\n")}\n\n${t("checkout2.confirmAnyway")}`
        );
        if (ok) retryWith = [...new Set([...confirmed, ...found.map((w) => w.code)])];
      } else {
        // Ошибка валидации клиента ({"client": {"phone": [...]}}) — к своему полю.
        const cd = e.response?.status === 400 ? e.response.data?.client : null;
        if (cd && typeof cd === "object" && !Array.isArray(cd) && (cd.phone || cd.full_name || cd.company_name)) {
          setFieldErr({
            ...(cd.phone ? { phone: [].concat(cd.phone).join(" ") } : {}),
            ...(cd.full_name || cd.company_name ? { name: [].concat(cd.full_name || cd.company_name).join(" ") } : {}),
          });
          focusFirstInvalid();
        } else {
          setError(apiError(e, t("common.error")));
        }
      }
    } finally {
      setBusy(false);
    }
    // Подтвердили — тот же заказ уходит ещё раз, уже с кодами подтверждения.
    if (retryWith) return submit(retryWith);
    return undefined;
  }

  const isMatModal = !!(cut && cut.material && !cut.service); // окно материала
  const cutPiece = isMatModal && cut.mode === "PIECE";
  // «Только резка» (материал клиента) и гравировка — свои окна без материала
  // со склада: цену там называют под заказ, и складовщик тоже.
  const ownCutRunM = cut?.ownCut ? Number(cut.running_meters) || 0 : 0;
  const ownCutRate = cut?.ownCut ? Number(cut.cutRate) || 0 : 0;
  const engRate = cut?.engraving ? Number(cut.rate) || 0 : 0;
  // Отходы: количество в выбранной мерке. У квадратов его можно ввести
  // размерами (обрезок мерят рулеткой) или готовой площадью — не всякий
  // обрезок прямоугольный.
  const wasteRate = cut?.waste ? Number(cut.rate) || 0 : 0;
  const wasteAmount = !cut?.waste
    ? 0
    : cut.mode === "SHELF"
    ? Number(cut.pieces) || 0
    : cut.mode === "SQM"
    ? (Number(cut.width) && Number(cut.length) ? areaOf(cut.width, cut.length) : Number(cut.amount) || 0)
    : Number(cut.amount) || 0;
  // Единица подписи — та же, что уйдёт в чек.
  const wasteUnit = !cut?.waste
    ? ""
    : cut.mode === "METER" ? t("unit.METER") : ["PIECE", "SHELF"].includes(cut.mode) ? t("unit.PIECE") : t("unit.SQM");
  // Сколько кусков с каждого остатка полки уже в корзине (D-201).
  const shelfInCart = cart.reduce(
    (acc, l) => (l.leftoverId ? { ...acc, [l.leftoverId]: (acc[l.leftoverId] || 0) + Number(l.amount || 0) } : acc),
    {}
  );
  // Каталожная цена для мерки: подставляется при переключении. Своя у каждой,
  // потому что «300 за квадрат» и «300 за штуку» — разные деньги.
  const wasteCatalogue = (mode) => {
    const svc = cut?.service;
    if (!svc) return "";
    const v = mode === "METER" ? svc.rate_per_pm : mode === "PIECE" ? svc.rate_per_piece : svc.rate_flat;
    return Number(v) > 0 ? String(v) : "";
  };
  // Рулон продаётся ДЛИНОЙ, и решает это справочник, а не мастер: ширина у
  // рулона постоянная (её режут поперёк целиком), выбирать её нечего. Поэтому
  // для такого материала показываем ОДНО поле — длину, а ширину пишем надписью.
  const cutRollMat = isMatModal ? (cut.material || materials.find((m) => m.id === Number(cut.materialId))) : null;
  const cutRoll = !!(cutRollMat && cutRollMat.sells_by_metre);
  const cutRollLen = cutRoll ? Number(cut.length) || 0 : 0;
  const cutRollRate = cutRoll ? Number(cut.matPrice ?? cutRollMat.price_per_pm) || 0 : 0;
  const cutRollTotal = cutRoll ? ceilSom(cutRollLen * cutRollRate) : 0;
  // Контурная резка по рулону — ОТДЕЛЬНАЯ работа, а не отрез поперёк: тот в
  // цене метра уже сидит. Поэтому она за галочкой и со своей длиной реза,
  // которую вводит мастер: из длины отреза её не вывести (метр плёнки можно
  // изрезать на десять метров контура).
  const cutRollWorkOn = cutRoll && !!cut?.rollCut;
  const cutRollRunM = cutRollWorkOn ? Number(cut.running_meters) || 0 : 0;
  const cutRollWorkRate = cutRollWorkOn ? Number(cut.cutRate) || 0 : 0;
  const cutRollWork = ceilSom(cutRollRunM * cutRollWorkRate);
  // Списывается вся ширина полотна — это и есть остаток после отреза.
  // Рулоны этого материала — початые первыми, как их и режут.
  const cutRolls = cutRoll
    ? rolls
        // Форма партии — ROLL: у листовой ширина тоже задана, и она пролезла бы
        // в выбор «из какого рулона режем», где ей делать нечего.
        .filter((r) => r.material === cutRollMat.id && r.form === "ROLL" && Number(r.metres_remaining) > 0)
        .sort((a, b) => new Date(a.received_at) - new Date(b.received_at))
    : [];
  // Партии ЛИСТА того же материала: пачки с разной ценой закупки. Выбор нужен
  // по той же причине, что и у рулона, — мастер берёт лист из конкретной пачки,
  // а не из той, которую первой посчитал бы FIFO.
  // Партии в окне: у листа — пачки, у штучного — поставки. Форма партии совпадает
  // с формой материала, поэтому фильтр один, а не два разных.
  const cutLotForm = cutRollMat && !cutRollMat.is_roll_material ? "PIECE" : "SHEET";
  const cutSheetLots = isMatModal && cutRollMat && !cutRoll
    ? rolls
        .filter((r) => r.material === cutRollMat.id && r.form === cutLotForm && Number(r.remaining_area) > 0)
        .sort((a, b) => new Date(a.received_at) - new Date(b.received_at))
    : [];
  const cutSheetLotPicked =
    cutSheetLots.find((r) => String(r.id) === String(cut?.lotId)) || cutSheetLots[0] || null;
  // По умолчанию — первый в очереди: початый дожигают раньше целого.
  const cutRollPicked =
    cutRolls.find((r) => String(r.id) === String(cut?.rollId)) || cutRolls[0] || null;
  // Обрезок: ширина рулона минус то, что реально уходит клиенту. Полосу 0.5 м
  // от рулона 0.9 отрезают на всю ширину, 0.4 остаётся в цехе.
  const cutUsedWidth = cutRoll ? Number(cut.usedWidth) || 0 : 0;
  // Ширина — ТОГО рулона, с которого режем: она заморожена в партии, а в
  // карточке лишь значение по умолчанию (под одной карточкой лежат рулоны
  // разной ширины). Обрезок и «шире рулона» считаются от неё же.
  const cutFullWidth = cutRoll
    ? Number(cutRollPicked?.width) || Number(cutRollMat.roll_width) || 0
    : 0;
  const cutOffcut =
    cutUsedWidth > 0 && cutUsedWidth < cutFullWidth && cutRollLen > 0
      ? +((cutFullWidth - cutUsedWidth) * cutRollLen).toFixed(3)
      : 0;
  const cutRollLeft = cutRollPicked
    ? Number(cutRollPicked.metres_remaining || 0) - cutRollLen
    : Number(cutRollMat?.metres_remaining || 0) - cutRollLen;
  // РУЛОН ПО КВ.М ИЗДЕЛИЯ (CALC-10): второй способ, если у рулона задана цена
  // за кв.м. Клиент платит ширина × длина изделия × цена за кв.м, а со склада
  // уходит вся ширина рулона × длина — как у метров; лишняя полоса — обрезок.
  const cutRollAreaOk = cutRoll && Number(cutRollMat.price_per_sqm) > 0;
  const cutRollByArea = cutRollAreaOk && cut?.rollMode === "SQM";
  const cutRollSqmRate = cutRollByArea ? Number(cut.sqmPrice ?? cutRollMat.price_per_sqm) || 0 : 0;
  const cutRollProdArea =
    cutRollByArea && cutUsedWidth > 0 && cutRollLen > 0 ? areaOf(cut.usedWidth, cut.length) : 0;
  const cutRollMatTotal = cutRollByArea ? ceilSom(cutRollProdArea * cutRollSqmRate) : cutRollTotal;
  const cutRollStockArea = cutRoll ? +(cutFullWidth * cutRollLen).toFixed(3) : 0;
  // Деталей и проходов (2026-10-10): у реза по стороне/кривой и у гравировки
  // 12 одинаковых деталей — одна позиция. Площадь и длина реза считаются на все
  // детали и округляются один раз — как на сервере; проходы умножают ставку.
  const cutParts =
    cut && (cut.engraving || (isMatModal && CUT_MODES.includes(cut.mode)))
      ? Math.min(1000, Math.max(1, Math.floor(Number(cut.parts)) || 1))
      : 1;
  const cutPasses = cut?.engraving ? Math.min(20, Math.max(1, Math.floor(Number(cut.passes)) || 1)) : 1;
  const cutArea =
    cut && Number(cut.width) && Number(cut.length) ? partsArea(cut.width, cut.length, cutParts) : 0;
  const cutMat = cut ? (cut.material || materials.find((m) => m.id === Number(cut.materialId))) : null;
  // Сколько площади просит эта строка и сколько её осталось на складе. В корзине
  // уже может лежать этот же материал — учитываем, иначе две строки по 8 кв.м
  // при остатке 14 обе выглядели бы допустимыми.
  const cutInCart = cutMat
    ? cart.reduce(
        (sum, l) =>
          (l.kind === "material-area" || l.kind === "cutting") && l.materialId === cutMat.id
            ? sum + Number(l.area || 0)
            : (l.kind === "material" && l.id === cutMat.id ? sum + Number(l.qty || 0) : sum),
        0
      )
    : 0;
  const cutNeed = Number((cutArea + cutInCart).toFixed(3));
  const cutLeft = cutMat ? Number(Number(cutMat.quantity).toFixed(3)) : 0;
  const cutShort = cutMat && !cutPiece && cutArea > 0 ? Number((cutNeed - cutLeft).toFixed(3)) : 0;
  // Editable (overridable) prices — default to the material's catalogue values.
  const cutMatSqm = cut ? Number(cut.matPrice || 0) : 0;
  // Работа реза считается у услуги «внутренний монтаж» и в режимах реза.
  // Услуги резки в каталоге нет вовсе (её ещё не завели) — работа в чек НЕ
  // попадёт: строку резки не из чего собрать. Раньше касса всё равно считала
  // её в окне, а в чек клала один материал: показывала 472, добавляла 427.
  // Считаем работу только тогда, когда она правда будет продана.
  const cutWorkOn = cut?.service
    ? true
    : isMatModal && CUT_MODES.includes(cut.mode) && !!cuttingService;
  // Ставка: у монтажа — своя за кв.м, у реза — ставка станка/материала.
  const cutWorkRate = cut?.engraving
    ? engRate * cutPasses
    : cut?.service
    ? (cut.service.uses_running_meter
        ? Number(cut.cutRate || 0)
        // Монтаж по кв.м: ставка из окна (вписанная или от сервера), Q-5.
        : Number(cut.cutRate ?? cut.service.rate_flat ?? 0))
    : cutWorkOn
    ? Number(cut?.cutRate || 0)
    : 0;
  // Длина реза: у кривой — то, что ввёл мастер; у обычного реза — ОДНА сторона
  // куска, та, что вписана в «Длину». Площадь сюда не подставляется: кв.м и
  // пог.м разные величины, и работа от такой подстановки выходила втрое дешевле.
  const cutRunMOne = isMatModal ? runMetersFor(cut) : 0; // на одну деталь
  const cutRunM = cut?.service ? cutArea : isMatModal ? +(cutRunMOne * cutParts).toFixed(3) : 0;
  const cutWork = cutWorkOn ? cutWorkRate * cutRunM : 0;
  const cutMaterialSum = cutMatSqm * cutArea;
  const cutPieceQty = Number(String(cut?.qty ?? "").replace(",", ".")) || 1;
  // Цену за штуку админ может перебить прямо в кассе. Пока не трогал — работает
  // оптовая цена; вписанная руками цена оптовую отменяет (иначе непонятно, что
  // победило: та, что видишь в поле, или та, что включилась сама). Договорная
  // цена листа клиента тоже отменяет опт — так считает сервер.
  const cutPriceEdited = !!cut?.priceEdited;
  const cutPieceContract =
    cutPiece && !cutPriceEdited && cut.material.is_roll_material
      ? contractMaterial(cut.material.id, "PIECE")
      : null;
  const cutWholeSrc =
    cutPiece && !cutPriceEdited && cutPieceContract == null
      ? {
          wholesale_price: cut.material.wholesale_price,
          wholesale_min_qty: cut.material.wholesale_min_qty,
          tiers: cut.material.price_tiers,
        }
      : null;
  // Ступени опта целиком (Q-3), а не одна пара «опт / опт от».
  const cutWholeStep = cutWholeSrc ? wholesaleStep(cutWholeSrc, cutPieceQty) : null;
  const cutWholeNext = cutWholeSrc ? nextWholesaleStep(cutWholeSrc, cutPieceQty) : null;
  const cutWholeMin = cutWholeNext ? cutWholeNext.min : 0;
  const cutWholePrice = cutWholeNext ? cutWholeNext.price : 0;
  const cutPieceWholesale = !!cutWholeStep;
  const cutPieceUnit = cutWholeStep ? cutWholeStep.price : Number(cut?.piecePrice || 0);
  const cutPieceTotal = cutPiece ? cutPieceQty * cutPieceUnit : 0;
  // «Весь лист» тоже можно резать: работа = пог.м × ставка реза материала.
  const cutPieceRunM = Number(cut?.running_meters) || 0;
  const cutPieceRate = Number(cut?.cutRate || 0);
  const cutPieceWork =
    cutPiece && cut?.pieceCut && cuttingService ? cutPieceRate * cutPieceRunM : 0;
  // Резать просят, а услуги нет — единственный честный ответ «так продать
  // нельзя»: молча снять работу значит подарить её, а показать в окне и не
  // положить в чек — соврать. Оба варианта уже были.
  const cutNoService =
    isMatModal &&
    !cuttingService &&
    (CUT_MODES.includes(cut?.mode) || !!cut?.pieceCut || !!cut?.rollCut);
  // Длина реза, которую мастер должен ввести САМ и ещё не ввёл. У фигурного
  // реза длину кривой знает только он, и пустое поле раньше молча уезжало в чек
  // нулём: материал посчитан, а самая дорогая работа цеха — бесплатно. Пока
  // длины нет, позицию добавить нельзя; сервер её тоже не примет.
  const cutRunMMissing =
    !!cuttingService &&
    ((isMatModal && !cutRoll && !cutPiece && cut.mode === "CURVE" && !(cutRunM > 0)) ||
      (cutPiece && !!cut.pieceCut && !(cutPieceRunM > 0)));
  // Нулевая ставка/цена БЕЗ правки руками — это пустой каталог, а не скидка:
  // сервер такую строку отклонит, а здесь причина видна до кнопки. Вписанный
  // админом ноль — осознанный подарок, его пропускаем.
  const cutRateMissing =
    isMatModal && !cutRoll && !cutPiece && cutWorkOn && !(cutWorkRate > 0) && !cut.cutRateEdited;
  const cutPriceMissing =
    isMatModal && !cutRoll && !cutPiece && !(cutMatSqm > 0) && !cut.matPriceEdited;
  // Слово для целой единицы в этом окне: лист или рулон.
  // Единица целой штуки в подписях окна. У ЛИСТОВОГО материала это лист или
  // рулон, у штучного — его собственная (шт, кг, л): «Цена за лист» на
  // саморезах отвечала не на тот вопрос.
  const cutWholeUnit = cutMat && !cutMat.is_roll_material
    ? t(`unit.${cutMat.unit || "PIECE"}`)
    : wholeUnitOf(cutMat);
  // Итог = сумма округлённых вверх строк (как в чеке): лист/материал + работа.
  const cutTotal = cutRoll
    ? cutRollMatTotal + cutRollWork
    : cutPiece
    ? ceilSom(cutPieceTotal) + ceilSom(cutPieceWork)
    : ceilSom(cutWork) + ceilSom(cutMaterialSum);

  // Почему «Добавить» в окне позиции неактивна. Серая кнопка без причины читалась
  // как поломка («нажимаю — не добавляется»); теперь под ней сказано, чего не
  // хватает. Порядок проверок — тот же, что в прежнем условии disabled.
  let addBlock = null;
  if (cut) {
    if (cut.ownCut) {
      if (!(ownCutRunM > 0)) addBlock = "needRunM";
      else if (!(ownCutRate > 0)) addBlock = "needRate";
      else if (!svcById(cut.cutServiceId)) addBlock = "needMachine";
    } else if (cut.waste && cut.mode === "SHELF") {
      if (!cut.leftover) addBlock = "needLeftover";
      else if (!(wasteAmount >= 1) || !Number.isInteger(wasteAmount)) addBlock = "needAmount";
      else if (wasteAmount > shelfAvailable(cut, shelfInCart)) addBlock = "shelfShort";
      else if (!(wasteRate > 0)) addBlock = "needRate";
    } else if (cut.waste) {
      if (!(wasteAmount > 0)) addBlock = "needAmount";
      else if (!(wasteRate > 0)) addBlock = "needRate";
    } else if (cut.engraving) {
      if (!cutArea) addBlock = "needSize";
      else if (!(engRate > 0)) addBlock = "needRate";
    } else if (cutNoService) {
      addBlock = "noCutService";
    } else if (cutRoll) {
      if (!(cutRollLen > 0)) addBlock = "needRollLen";
      else if (cutRollByArea && !(cutUsedWidth > 0)) addBlock = "needSize";
      else if (cutRollByArea && !(cutRollSqmRate > 0)) addBlock = "needMatPrice";
      else if (!cutRollByArea && !(cutRollRate > 0)) addBlock = "needRollPrice";
      else if (cutRollLeft < 0) addBlock = "rollShort";
      else if (cutUsedWidth > cutFullWidth) addBlock = "rollTooWide";
      else if (cutRollWorkOn && !(cutRollRunM > 0)) addBlock = "needRunM";
    } else if (cutPiece) {
      if (!(Number(cut.qty) > 0)) addBlock = "needAmount";
      else if (!(cutPieceUnit > 0)) addBlock = "needPiecePrice";
      else if (cutRunMMissing) addBlock = "needRunM";
    } else if (!cutArea) addBlock = "needSize";
    else if (cut.service && !cut.materialId) addBlock = "needMaterial";
    else if (cutRunMMissing) addBlock = "needRunM";
    else if (cutRateMissing) addBlock = "needRate";
    else if (cutPriceMissing) addBlock = "needMatPrice";
  }

  return (
    <>
      <h1>{t("checkout.title")}</h1>

      <div className="pos">
        <div className="pos-main">
          <div className="toolbar">
            <input
              className="search"
              type="search"
              aria-label={t("common.search")}
              placeholder={t("common.search")}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <select aria-label={t("common.category")} value={category} onChange={(e) => setCategory(e.target.value)}>
              <option value="">{t("common.all")}</option>
              {categories.map((c) => (<option key={c} value={c}>{c}</option>))}
            </select>
          </div>

          {catalogError && !materials.length && !services.length && <LoadError onRetry={loadCatalog} />}
          <div className="pos-grid">
            {visibleProducts.map((p) => {
              const st = stockState(p);
              const stock = stockLabel(p);
              // Штучный материал без цены в каталоге продать нечем: раньше
              // плитка «0 сом» нажималась и строка уходила в чек бесплатно.
              // Лист/рулон и услуги свою причину покажут в окне.
              const noPrice = p.kind === "material" && !p.is_roll_material && !(p.price > 0);
              return (
              <button
                key={p.key}
                className={`pos-product${st ? (st.out ? " is-out" : " is-low") : ""}`}
                onClick={() => tapProduct(p)}
                disabled={!!st?.out || noPrice}
                title={st?.out ? t("checkout.outOfStockBlock") : noPrice ? t("checkout.priceMissing") : undefined}
              >
                {(p.kind === "service" || p.kind === "own-cut") && <span className="p-tag">{t(`serviceKind.${p.serviceKind}`)}</span>}
                {st && (
                  <span className={`badge ${st.out ? "red" : "amber"}`} style={{ alignSelf: "flex-start", marginBottom: 6 }}>
                    {st.out ? t("checkout.outOfStock") : t("warehouse.lowStock")}
                  </span>
                )}
                <div>
                  <div className="p-name">{p.name}</div>
                  <div className="p-cat">{p.category}</div>
                  {stock && <div className="p-stock">{t("checkout.stockLeft")} {stock}</div>}
                </div>
                <div className="p-price">
                  {p.kind === "own-cut" ? (
                    // Цены на плитке нет: её называют в окне под каждый заказ.
                    <span className="muted" style={{ fontSize: 12 }}>{t("checkout.ownCutPriceTile")}</span>
                  ) : p.kind === "material" ? (
                    p.sells_by_metre ? (
                      // У рулона цена — за погонный метр; «за лист целиком» у
                      // него не бывает. Вторая цена — за кв.м изделия (CALC-10),
                      // если её задали.
                      <>
                        {ceilSom(p.price_per_pm)}{" "}
                        {t("checkout.perPieceShort", { unit: t("unit.METER") })}
                        {p.price_per_sqm > 0 && (
                          <div className="muted" style={{ fontSize: 12 }}>
                            {ceilSom(p.price_per_sqm)}{" "}
                            {t("checkout.perPieceShort", { unit: t("unit.SQM") })}
                          </div>
                        )}
                      </>
                    ) : p.is_roll_material ? (
                      <>
                        {/* Обе цены сразу: за квадрат — по ней считается кусок,
                            за лист — по ней продают целиком. Раньше на плитке
                            стояла одна, и у материала без цены за лист касса
                            показывала «0 сом» (price_per_unit у листового
                            материала не заполняется). */}
                        {ceilSom(p.sqm_price)} {t("checkout.perPieceShort", { unit: t("unit.SQM") })}
                        {p.piece_price > 0 && (
                          <div className="muted" style={{ fontSize: 12 }}>
                            {ceilSom(p.piece_price)}{" "}
                            {t("checkout.perPieceShort", { unit: wholeUnitOf(p) })}
                          </div>
                        )}
                      </>
                    ) : noPrice ? (
                      <span style={{ color: "var(--danger-ink)", fontSize: 12 }}>{t("checkout.priceMissingShort")}</span>
                    ) : (
                      formatMoney(ceilSom(p.price))
                    )
                  ) : p.uses_free_measure ? (
                    // Мерку и цену называют в окне: у отходов их три, и какая
                    // нужна — решают по товару, от которого отход остался.
                    <span className="muted" style={{ fontSize: 12 }}>{t("checkout.wastePriceTile")}</span>
                  ) : p.uses_area ? (
                    `${ceilSom(p.rate_flat)} ${t("checkout.perPieceShort", { unit: t("unit.SQM") })}`
                  ) : p.uses_pieces ? (
                    `${ceilSom(p.rate_per_piece)} сом/букву`
                  ) : (
                    formatMoney(ceilSom(p.base_price))
                  )}
                </div>
              </button>
              );
            })}
            {!visibleProducts.length && !catalogError && <p className="muted">{t("common.empty")}</p>}
          </div>
        </div>

        <div className="pos-cart card">
          <div className="row" style={{ justifyContent: "space-between", alignItems: "center", gap: 8, margin: "0 0 10px" }}>
            <h3 style={{ margin: 0 }}>{t("checkout.receipt")}</h3>
            <div className="row" style={{ gap: 4, margin: 0 }}>
              <button type="button" className="ghost" onClick={() => setQuotesOpen(true)}>
                {t("checkout2.quotesList")}
              </button>
              {(cart.length > 0 || client.phone || client.full_name || client.company_name || orderTitle) && (
                <button type="button" className="ghost" onClick={clearAll}>
                  {t("checkout.clear")}
                </button>
              )}
            </div>
          </div>
          {quoteId && (
            <p className="muted" style={{ fontSize: 12, margin: "0 0 8px" }}>{t("checkout2.fromQuote")}</p>
          )}
          {cart.length ? (
            cart.map((l) => (
              <div className="cart-line" key={l.key}>
                <div className="cl-info">
                  <div className="cl-name">{l.name}</div>
                  {l.kind === "cutting" ? (
                    <div className="cl-sub">
                      {Number(l.parts) > 1 ? `${l.parts} × ` : ""}
                      {l.width}×{l.length} = {l.area} {t("unit.SQM")} · {l.materialName} ·{" "}
                      {t("checkout.rateWork")} {l.rate} × {l.runM} {t("checkout.pmShort")}
                      {/* Строка без длины реза может прийти только из повтора
                          старого заказа, где работа ушла нулём. Сервер такой
                          заказ не примет — говорим об этом заранее. */}
                      {!(Number(l.runM) > 0) && (
                        <span className="badge warn" style={{ marginLeft: 6 }}>{t("checkout.runMetersMissingLine")}</span>
                      )}
                    </div>
                  ) : l.kind === "cut-work" ? (
                    <div className="cl-sub">
                      {/* Материал в подписи есть не всегда (режут чужой) —
                          тогда и точку-разделитель не рисуем. */}
                      {t("checkout.rateWork")} {l.rate} × {l.runM} {t("checkout.pmShort")}
                      {l.materialName ? ` · ${l.materialName}` : ""}
                      {!(Number(l.runM) > 0) && (
                        <span className="badge warn" style={{ marginLeft: 6 }}>{t("checkout.runMetersMissingLine")}</span>
                      )}
                    </div>
                  ) : l.kind === "cut-own" ? (
                    <div className="cl-sub">
                      <span className="badge" style={{ marginRight: 6 }}>{t("checkout.ownCutTag")}</span>
                      {l.note ? `${l.note} · ` : ""}
                      {l.rate} × {l.runM} {t("checkout.pmShort")}
                      {l.machine ? ` · ${l.machine}` : ""}
                      {!(Number(l.runM) > 0) && (
                        <span className="badge warn" style={{ marginLeft: 6 }}>{t("checkout.runMetersMissingLine")}</span>
                      )}
                    </div>
                  ) : l.kind === "waste" ? (
                    <div className="cl-sub">
                      {l.leftoverLabel ? `${t("shelf.specFrom", { label: l.leftoverLabel })} · ` : ""}
                      {l.mode === "SQM" && l.width && l.length ? `${l.width}×${l.length} = ` : ""}
                      {trimQty(l.amount)} {l.mode === "METER" ? t("unit.METER") : l.mode === "PIECE" ? t("unit.PIECE") : t("unit.SQM")}
                      {" · "}{l.rate}{" "}
                      {t("checkout.perPieceShort", {
                        unit: l.mode === "METER" ? t("unit.METER") : l.mode === "PIECE" ? t("unit.PIECE") : t("unit.SQM"),
                      })}
                      {l.note ? ` · ${l.note}` : ""}
                    </div>
                  ) : l.kind === "engraving" ? (
                    <div className="cl-sub">
                      {Number(l.parts) > 1 ? `${l.parts} × ` : ""}
                      {l.width}×{l.length} = {l.area} {t("unit.SQM")} · {l.rate}
                      {Number(l.passes) > 1 ? ` × ${l.passes} ${t("checkout2.passesShort")}` : ""}{" "}
                      {t("checkout.perPieceShort", { unit: t("unit.SQM") })}
                      {l.note ? ` · ${l.note}` : ""}
                    </div>
                  ) : l.kind === "material-metre" ? (
                    // Рулон: показываем длину и ставку за метр — ширины тут нет
                    // намеренно, она в расчёт цены не входит.
                    <div className="cl-sub">
                      {l.length} {t("unit.METER")} · {l.price} {t("checkout.perPieceShort", { unit: t("unit.METER") })}
                      {l.rollName ? ` · ${t("checkout.fromRoll", { roll: l.rollName })}` : ""}
                    </div>
                  ) : l.kind === "material-roll-area" ? (
                    // Рулон по кв.м изделия (CALC-10): размеры изделия и цена за
                    // кв.м; со склада уйдёт вся ширина рулона.
                    <div className="cl-sub">
                      {l.width}×{l.length} = {l.area} {t("unit.SQM")} · {l.price} {t("checkout.perPieceShort", { unit: t("unit.SQM") })}
                      {l.rollName ? ` · ${t("checkout.fromRoll", { roll: l.rollName })}` : ""}
                    </div>
                  ) : l.kind === "material-area" ? (
                    <div className="cl-sub">{l.width}×{l.length} = {l.area} {t("unit.SQM")} · {l.price} {t("checkout.perPieceShort", { unit: t("unit.SQM") })}</div>
                  ) : l.mode === "PIECE" ? (
                    <div className="cl-sub">
                      {unitPrice(l)} {t("checkout.perPieceShort", { unit: l.unitWord || t("warehouse.unitSheet") })}
                      {isWholesale(l) && (
                        <span className="badge ok" style={{ marginLeft: 6 }}>{t("checkout.wholesale")}</span>
                      )}
                    </div>
                  ) : l.kind === "service" && (isAdmin || l.staff_sets_rate) ? (
                    // Цена по договорённости: админ вписывает у любой услуги,
                    // складовщик — там, где это разрешено услуге.
                    <div className="cl-sub">
                      <input
                        type="number"
                        inputMode="decimal"
                        min="0"
                        step="any"
                        value={l.unit_price}
                        onChange={(e) => setLinePrice(l.key, e.target.value)}
                        aria-label={`${t("checkout2.unitPrice")}: ${l.name}`}
                        style={{ width: 96, minHeight: 0, height: 28, padding: "2px 6px" }}
                      />{" "}
                      {t("checkout2.somPerUnit")}
                      {l.priceEdited && <span className="badge" style={{ marginLeft: 6 }}>{t("checkout2.byAgreement")}</span>}
                    </div>
                  ) : (
                    <div className="cl-sub">{formatMoney(unitPrice(l))} / ед.</div>
                  )}
                  {/* Маржа строки до оформления — только тем, кто видит закупку.
                      Себестоимость тут прикидка по партиям на сейчас. */}
                  {lineMargins?.[cart.indexOf(l)] && (
                    <div className="cl-sub" style={{ color: lineMargins[cart.indexOf(l)].margin < 0 ? "var(--danger-ink)" : undefined }}>
                      {t("checkout2.lineMargin", {
                        sum: formatNumber(lineMargins[cart.indexOf(l)].margin),
                        pct: lineMargins[cart.indexOf(l)].pct,
                      })}
                    </div>
                  )}
                  {/* Исполнитель работы — кому пойдёт выработка в ведомости. */}
                  {WORK_KINDS.includes(l.kind) && executors?.length > 0 && (
                    <div className="cl-sub">
                      <select
                        value={l.executor ?? ""}
                        onChange={(e) => setLineExecutor(l.key, e.target.value)}
                        aria-label={`${t("checkout2.executor")}: ${l.name}`}
                        title={t("checkout2.executor")}
                        style={{ width: "auto", minHeight: 0, height: 28, padding: "2px 6px" }}
                      >
                        <option value="">{t("checkout2.executor")}: {t("checkout2.executorNone")}</option>
                        {executors.map((e) => (
                          <option key={e.id} value={e.id}>{t("checkout2.executor")}: {e.full_name}</option>
                        ))}
                      </select>
                    </div>
                  )}
                </div>
                {!["cutting", "material-area", "material-metre", "material-roll-area", "cut-work", "cut-own", "engraving", "waste"].includes(l.kind) && (
                  <div className="stepper">
                    <button onClick={() => changeQty(l.key, -1)} aria-label={t("checkout.qtyMinus")}>−</button>
                    {/* Поле, а не подпись: одну-две штуки удобнее доклацать
                        кнопками, две сотни — вписать. */}
                    <input
                      className="qty"
                      type="number"
                      step="any"
                      min="0"
                      value={l.qty}
                      onChange={(e) => setQty(l.key, e.target.value)}
                      onBlur={(e) => {
                        // Ушли из поля, а там пусто или ноль — позиции в чеке
                        // нет смысла: убираем, как это делает минус до нуля.
                        if (!(Number(e.target.value) > 0)) removeLine(l.key);
                      }}
                      aria-label={`${t("checkout.qty")}: ${l.name}`}
                    />
                    <button onClick={() => changeQty(l.key, 1)} aria-label={t("checkout.qtyPlus")}>+</button>
                  </div>
                )}
                <div className="cl-total">
                  {/* «Каталог → итог»: правила прайса меняют строку — старая
                      цена зачёркнута рядом, чтобы кассир видел, откуда сумма. */}
                  {(() => {
                    // Пока ответ сервера не пришёл — прикидка; пришёл — его
                    // сумма, та же, что в «Итого» и в чеке (Q-3).
                    const shown = lineShown(l, cart.indexOf(l));
                    return (
                      <>
                        {shown.total !== shown.catalog && (
                          <s className="muted cl-was">{formatNumber(shown.catalog)}</s>
                        )}
                        {formatNumber(shown.total)}
                      </>
                    );
                  })()}
                </div>
                <button className="ghost" onClick={() => removeLine(l.key)} title={t("common.delete")} aria-label={t("common.delete")}><Icon name="x" size={16} /></button>
              </div>
            ))
          ) : (
            <div className="pos-empty">{t("checkout.tapToAdd")}</div>
          )}

          {/* Правила прайса заказа. «Срочно» закрыт, пока владелец не задал
              наценку: молча оформить «срочно за 0 %» — обмануть кассира. */}
          <div className="pos-rules">
            <label
              className={`pos-urgent${urgencyPct > 0 ? "" : " disabled"}`}
              title={urgencyPct > 0 ? undefined : t("checkout.urgentOff")}
            >
              <input
                type="checkbox"
                checked={urgentOn}
                disabled={!(urgencyPct > 0)}
                onChange={(e) => setIsUrgent(e.target.checked)}
                aria-label={t("checkout.urgent")}
                aria-describedby={urgencyPct > 0 ? undefined : "urgent-hint"}
              />
              <span>
                {t("checkout.urgent")}
                {urgencyPct > 0 && <span className="muted"> +{formatNumber(urgencyPct, { max: 2 })} %</span>}
              </span>
            </label>
            {!(urgencyPct > 0) && (
              <p id="urgent-hint" className="muted" style={{ fontSize: 12, margin: "2px 0 0" }}>{t("checkout.urgentOff")}</p>
            )}
            {isAdmin ? (
              <Field
                style={{ margin: "8px 0 0" }}
                label={t("checkout.discount")}
                hint={
                  clientDiscount > 0
                    ? t("checkout.discountFromClient", { n: formatNumber(clientDiscount, { max: 2 }) })
                    : t("checkout.discountAdminHint")
                }
              >
                <input
                  type="number"
                  inputMode="decimal"
                  min="0"
                  max="100"
                  value={discountOverride ?? ""}
                  placeholder={String(clientDiscount)}
                  onChange={(e) => setDiscountOverride(e.target.value === "" ? null : e.target.value)}
                />
              </Field>
            ) : (
              clientDiscount > 0 && (
                <p className="pos-discount">
                  {t("checkout.clientDiscount", { n: formatNumber(clientDiscount, { max: 2 }) })}
                </p>
              )
            )}
            {/* Телефон набран без выбора из подсказки, а номер уже есть в базе
                (Q-4): заказ ляжет на этого клиента — говорим заранее, и итог
                уже посчитан с его скидкой и договорными ценами. */}
            {phoneClient && (
              <p className="pos-discount">
                {Number(phoneClient.discount_percent) > 0
                  ? t("checkout.phoneClientDiscount", {
                      name: phoneClient.client_name || client.phone,
                      n: formatNumber(phoneClient.discount_percent, { max: 2 }),
                    })
                  : t("checkout.phoneClient", { name: phoneClient.client_name || client.phone })}
                {phoneClient.client_name_mismatch && ` ${t("checkout.phoneClientOtherName")}`}
              </p>
            )}
            {/* Гарантия / переделка за счёт цеха (админ): цены строк 0,
                материал списывается, себестоимость видна в марже исходного заказа. */}
            {isAdmin && (
              <div style={{ marginTop: 8 }}>
                <label className="pos-urgent">
                  <input
                    type="checkbox"
                    checked={warranty.on}
                    onChange={(e) => setWarranty({ ...warranty, on: e.target.checked })}
                  />
                  <span>{t("checkout2.warranty")}</span>
                </label>
                {warranty.on && (
                  <div className="card" style={{ padding: 10, marginTop: 6 }}>
                    <p className="muted" style={{ fontSize: 12, margin: "0 0 6px" }}>{t("checkout2.warrantyHint")}</p>
                    <Field label={t("checkout2.warrantyOrder")} hint={warranty.lookup || undefined}>
                      <input
                        inputMode="numeric"
                        value={warranty.orderNo}
                        onChange={(e) => setWarranty({ ...warranty, orderNo: e.target.value, orderId: null, lookup: "" })}
                        onBlur={findWarrantyOrder}
                        placeholder="№"
                      />
                    </Field>
                    <Field label={t("checkout2.warrantyReason")} required error={fieldErr.warrantyReason}>
                      <input
                        value={warranty.reason}
                        maxLength={255}
                        onChange={(e) => setWarranty({ ...warranty, reason: e.target.value })}
                      />
                    </Field>
                    <Field label={t("checkout2.warrantyCulprit")} style={{ marginBottom: 0 }}>
                      <input
                        value={warranty.culprit}
                        maxLength={120}
                        onChange={(e) => setWarranty({ ...warranty, culprit: e.target.value })}
                      />
                    </Field>
                  </div>
                )}
              </div>
            )}
          </div>

          {rulesChangeTotal && cart.length > 0 && (
            <div className="pos-catalog">
              <div className="crow">
                <span className="muted">{t("checkout.catalogTotal")}</span>
                <s className="muted">{formatMoney(catalogTotal)}</s>
              </div>
              <div className="muted" style={{ fontSize: 12 }}>
                {/* Что сработало — по ответу сервера (Q-3): «Минимум строки»
                    только если минимум и правда применён, скидка — та, что
                    сервер взял (в т.ч. клиента, найденного по телефону). */}
                {fresh
                  ? rulesLabel(preview.data, t)
                  : [
                      urgentOn ? t("checkout.rulesUrgency", { n: formatNumber(urgencyPct, { max: 2 }) }) : null,
                      discountPct > 0 ? t("checkout.rulesDiscount", { n: formatNumber(discountPct, { max: 2 }) }) : null,
                      minHit ? t("checkout.rulesMinimum") : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
              </div>
            </div>
          )}

          {/* Расчёт сервера: маржа (только админу и бухгалтеру), предупреждения
              «проверьте размеры» и причина, по которой заказ не соберётся. */}
          {fresh && preview.data.margin != null && cart.length > 0 && (
            <div className="pos-catalog">
              <div className="crow">
                <span className="muted">{t("checkout2.cost")}</span>
                <span className="muted">{formatMoney(preview.data.cost_total)}</span>
              </div>
              <div className="crow">
                <span className="muted">{t("checkout2.margin")}</span>
                <strong style={{ color: Number(preview.data.margin) < 0 ? "var(--danger-ink)" : undefined }}>
                  {formatMoney(preview.data.margin)}
                  {Number(preview.data.total_price) > 0 &&
                    ` · ${Math.round((Number(preview.data.margin) / Number(preview.data.total_price)) * 100)}%`}
                </strong>
              </div>
              <div className="muted" style={{ fontSize: 12 }}>{t("checkout2.costEstimate")}</div>
            </div>
          )}
          {fresh &&
            [...(preview.data.confirm_warnings || []), ...(preview.data.warnings || [])].map((w, i) => (
              <p key={`${w.code}-${i}`} className="callout" role="status" style={{ fontSize: 13, margin: "6px 0" }}>
                {w.code === "below_cost"
                  ? t("checkout.warnBelowCost", { name: w.name, sum: formatMoney(w.line_total) })
                  : w.code === "low_manual_price"
                  ? t("checkout2.warnLowPrice", {
                      name: w.name,
                      price: formatMoney(w.price),
                      catalog: formatMoney(w.catalog_price),
                      pct: formatNumber(w.percent, { max: 2 }),
                    })
                  : w.code === "cost_unknown"
                  ? t("checkout.warnCostUnknown")
                  : w.message || w.code}
                {/* «Строка выше порога» и «деталь больше листа» складовщик не
                    подтверждает сам (CALC-06): оформит администратор. */}
                {w.admin_only && <strong>{" "}{t("checkout2.adminOnlyConfirm")}</strong>}
              </p>
            ))}
          {!fresh && previewErr && cart.length > 0 && (
            previewShort ? (
              <p className="callout" role="alert" style={{ fontSize: 13, margin: "6px 0", color: "var(--danger-ink)" }}>
                {previewErr} {t("checkout2.stockShortBlock")}
              </p>
            ) : (
              <p className="muted" style={{ fontSize: 12, margin: "6px 0" }} role="status">{previewErr}</p>
            )
          )}

          <div className="pos-total"><span>{t("common.total")}</span><span>{formatMoney(total)}</span></div>

          {/* Название заказа — чтобы потом в чеках узнавать работу, а не гадать
              по номеру. Необязательное. */}
          <Field style={{ marginTop: 10 }} label={t("checkout.orderTitle")}>
            {(a) => (
              <>
              <input {...a}
              value={orderTitle}
              onChange={(e) => setOrderTitle(e.target.value)}
              placeholder={t("checkout.orderTitlePh")}
              list="order-title-hints"
            />
              <datalist id="order-title-hints">
              {titleHints.map((x) => (
                <option key={x} value={x} />
              ))}
            </datalist>
              </>
            )}
          </Field>

          {/* Дата заказа задним числом — только админу: по ней считаются
              выручка, прибыль по дням и складской лист, то есть она правит
              деньги уже закрытых месяцев. Складовщик оформляет сегодняшним. */}
          {isAdmin && (
            <Field label={t("checkout.orderDate")}>
              {(a) => (
                <>
                <input {...a}
                type="date"
                value={orderDate}
                max={todayStr()}
                onChange={(e) => setOrderDate(e.target.value)}
              />
                <p className="muted" style={{ fontSize: 12, margin: "4px 0 0" }}>
                {orderDate !== todayStr() ? t("checkout.orderDateBack") : t("checkout.orderDateHint")}
              </p>
                </>
              )}
            </Field>
          )}

          <div className="row" style={{ marginBottom: 12 }}>
            <Field style={{ minWidth: 120, flex: "0 0 auto", margin: 0 }} label={t("clients.type")}>
              <select value={client.type} onChange={(e) => { setClient({ ...client, type: e.target.value }); setClientId(null); setFieldErr({}); }}>
                <option value="PHYSICAL">{t("clients.physical")}</option>
                <option value="OSOO">{t("clients.osoo")}</option>
              </select>
            </Field>
            <Field
              className="grow"
              style={{ margin: 0, position: "relative" }}
              label={client.type === "OSOO" ? t("clients.companyName") : t("clients.fullName")}
              required={!clientId && !!client.phone}
              error={fieldErr.name}
            >
              {(aria) => (
                <>
                  <input
                    {...aria}
                    value={client.type === "OSOO" ? client.company_name : client.full_name}
                    onChange={(e) => {
                      setClient({
                        ...client,
                        [client.type === "OSOO" ? "company_name" : "full_name"]: e.target.value,
                      });
                      setClientId(null);
                      setFieldErr((er) => ({ ...er, name: undefined }));
                    }}
                    placeholder={t("checkout.clientNamePlaceholder")}
                    autoComplete="off"
                    role="combobox"
                    aria-expanded={matches.length > 0}
                    aria-controls="client-matches"
                    aria-autocomplete="list"
                    aria-activedescendant={matchIdx >= 0 ? `client-match-${matches[matchIdx]?.id}` : undefined}
                    onKeyDown={onNameKeyDown}
                  />
                  {matches.length > 0 && (
                    // Найденные клиенты — настоящие кнопки-варианты (role=option),
                    // а не <div onClick>: их выбирают стрелками и Enter, не
                    // убирая рук с клавиатуры.
                    <div className="card client-matches" id="client-matches" role="listbox" style={{ position: "absolute", zIndex: 5, width: "100%", padding: 6 }}>
                      {matches.map((m, i) => (
                        <button
                          key={m.id}
                          type="button"
                          role="option"
                          id={`client-match-${m.id}`}
                          aria-selected={i === matchIdx}
                          tabIndex={-1}
                          className={`crow client-match${i === matchIdx ? " active" : ""}`}
                          onMouseDown={(e) => { e.preventDefault(); pickClient(m); }}
                        >
                          <span>{m.display_name}</span><span className="muted">{m.phone}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </>
              )}
            </Field>
          </div>
          <Field label={t("clients.phone")} error={fieldErr.phone}>
            <input
              type="tel"
              inputMode="tel"
              autoComplete="tel"
              value={client.phone}
              onChange={(e) => { setClient({ ...client, phone: e.target.value }); setFieldErr((er) => ({ ...er, phone: undefined })); }}
              placeholder="+996…"
            />
          </Field>

          {/* Referral — only when registering a NEW client. Выбор — поиском на
              сервере: прежний <select> знал только первых 25 клиентов. */}
          {!clientId && client.phone && (
            <Field label={t("clients.referredByLabel")}>
              <ClientPicker
                value={referredBy}
                noneLabel={t("clients.noReferrer")}
                onChange={(id) => setReferredBy(id === "" ? "" : String(id))}
              />
            </Field>
          )}

          <label id="pay-method-label" style={{ marginTop: 10 }}>{t("checkout.paymentMethod")}</label>
          <div className="row" style={{ gap: 8, flexWrap: "wrap" }} role="group" aria-labelledby="pay-method-label">
            {["CASH", "MBANK", "DEMIRBANK", ...(pricingRules.online_payments_enabled ? ["ONLINE"] : [])].map((m) => (
              <button
                key={m}
                className={paymentMethod === m ? "" : "secondary"}
                aria-pressed={paymentMethod === m}
                style={{ flex: "1 1 45%" }}
                onClick={() => setPaymentMethod(m)}
              >
                {t(`checkout.${m.toLowerCase()}`)}
              </button>
            ))}
          </div>

          {/* Сдача клиента с прошлых заказов. Деньги уже у цеха — незачем
              выдавать их из ящика, чтобы тут же принять обратно: галочка
              закрывает ими новый заказ, и «к оплате» сразу становится меньше.
              Снял галочку — сдача остаётся лежать, её выдают в «Чеках». */}
          {paymentMethod !== "ONLINE" && clientChange > 0 && total > 0 && (
            <div
              className="card"
              style={{ background: "var(--primary-soft)", padding: 10, marginTop: 10 }}
            >
              <label style={{ display: "flex", gap: 8, alignItems: "flex-start", cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={useChange}
                  onChange={(e) => setUseChange(e.target.checked)}
                  style={{ width: 18, height: 18, marginTop: 2 }}
                />
                <span style={{ fontSize: 13 }}>
                  {t("checkout.hasChange", { sum: formatNumber(clientChange) })}
                  <div className="muted" style={{ fontSize: 12 }}>
                    {useChange
                      ? t("checkout.changeApplied", {
                          sum: formatNumber(appliedChange),
                          left: formatNumber(toPay),
                        })
                      : t("checkout.changeKept")}
                  </div>
                </span>
              </label>
            </div>
          )}

          {/* Аванс клиента (волна 2): деньги уже в кассе, галочка закрывает
              ими остаток заказа после сдачи. Снял — аванс остаётся на счету. */}
          {paymentMethod !== "ONLINE" && clientAdvance > 0 && total > 0 && !warranty.on && (
            <div
              className="card"
              style={{ background: "var(--primary-soft)", padding: 10, marginTop: 10 }}
            >
              <label style={{ display: "flex", gap: 8, alignItems: "flex-start", cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={useAdvance}
                  onChange={(e) => setUseAdvance(e.target.checked)}
                  style={{ width: 18, height: 18, marginTop: 2 }}
                />
                <span style={{ fontSize: 13 }}>
                  {t("checkout2.hasAdvance", { sum: formatNumber(clientAdvance) })}
                  <div className="muted" style={{ fontSize: 12 }}>
                    {useAdvance
                      ? t("checkout2.advanceApplied", {
                          sum: formatNumber(appliedAdvance),
                          left: formatNumber(toPay),
                        })
                      : t("checkout2.advanceKept")}
                  </div>
                </span>
              </label>
            </div>
          )}

          {/* Старый долг клиента — тут же, а не в другом разделе: он приходит
              за новым заказом и заодно отдаёт прошлое. Галочка ВЫКЛЮЧЕНА по
              умолчанию: это его деньги, и решает он. Долг принимает только
              админ — у складовщика такой галочки нет, как и в «Клиентах». */}
          {paymentMethod !== "ONLINE" && isAdmin && clientDebt > 0 && (
            <div
              className="card"
              style={{ background: "var(--warn-bg)", padding: 10, marginTop: 10 }}
            >
              <label style={{ display: "flex", gap: 8, alignItems: "flex-start", cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={payDebt}
                  onChange={(e) => setPayDebt(e.target.checked)}
                  style={{ width: 18, height: 18, marginTop: 2 }}
                />
                <span style={{ fontSize: 13 }}>
                  {t("checkout.hasDebt", { sum: formatNumber(clientDebt) })}
                  <div className="muted" style={{ fontSize: 12 }}>
                    {payDebt
                      ? `${t("checkout.debtWithOrder", { sum: formatNumber(cashNow) })} ${t("checkout.payDebtHowTo")}`
                      : t("checkout.debtKept")}
                  </div>
                </span>
              </label>
            </div>
          )}

          {/* Складовщик долг не принимает, но видеть его обязан: отгружать в долг
              клиенту, который уже должен, — решение, а не случайность (CLI-03). */}
          {paymentMethod !== "ONLINE" && !isAdmin && clientDebt > 0 && (
            <p className="callout" role="status" style={{ fontSize: 13, margin: "10px 0 0" }}>
              {t("checkout2.clientOwes", { sum: formatNumber(clientDebt) })}
            </p>
          )}

          {paymentMethod !== "ONLINE" && (
            <div className="field" style={{ marginTop: 10 }}>
              <label htmlFor="prepay-input">{t("checkout.prepay")}</label>
              <div className="row" style={{ gap: 8, margin: 0 }}>
                <input
                  id="prepay-input"
                  type="number"
                  inputMode="decimal"
                  min="0"
                  aria-invalid={fieldErr.prepay ? true : undefined}
                  aria-describedby={fieldErr.prepay ? "prepay-err" : undefined}
                  // С погашением долга «вся сумма» — это заказ и долг вместе:
                  // столько кассир и берёт из рук.
                  value={payFull ? String(owedNow.toFixed(0)) : prepay}
                  onChange={(e) => {
                    setPayFull(false);
                    setPrepay(e.target.value);
                    setFieldErr((er) => ({ ...er, prepay: undefined }));
                  }}
                  placeholder="0"
                  style={{ flex: 1 }}
                />
                {/* Обычный случай — заплатили всю сумму: одна кнопка вместо
                    набора цифр, чтобы касса не тормозила на каждой продаже.
                    Пока кнопка нажата, поле показывает живой итог, а серверу
                    уходит флаг «вся сумма», а не число. Вписал своё — флаг снят. */}
                <button
                  type="button"
                  className={payFull ? "" : "secondary"}
                  aria-pressed={payFull}
                  onClick={() => setPayFull(true)}
                  disabled={!total}
                >
                  {t("checkout.payFull")}
                </button>
              </div>
              {fieldErr.prepay && (
                <p className="field-error" id="prepay-err" role="alert">{fieldErr.prepay}</p>
              )}
              <p className="muted" style={{ fontSize: 12, margin: "4px 0 0" }}>
                {debtNow > 0 ? t("checkout.prepayWithDebtHint") : t("checkout.prepayHint")}
              </p>
              {/* Долг и сдача считаются от суммы ПОСЛЕ зачёта: заказ на 3 000
                  с зачтённой тысячей и внесёнными 2 000 — это оплаченный
                  заказ, а не долг в тысячу. С погашением долга — от заказа и
                  долга вместе: сначала закрывается заказ, остаток гасит долг
                  от старых к новым, и «долг» ниже — то, что останется висеть. */}
              {!payFull && Number(prepay || 0) < owedNow && (
                <div className="muted" style={{ fontSize: 13, marginTop: 4 }}>
                  {t("receipts.debt")}:{" "}
                  <strong style={{ color: "var(--danger-ink)" }}>
                    {formatMoney(owedNow - Number(prepay || 0))}
                  </strong>
                  {/* Долг без имени спросить не с кого: в карточках клиентов
                      такого заказа нет, и в «Финансах» он висит отдельной
                      строкой «из них без клиента». На проде 19.09 так набралось
                      10 103 сома по четырём заказам. Предупреждаем, но не
                      запрещаем: бывает, что клиента заводят потом. */}
                  {!clientId && !client.phone && (
                    <Field
                      style={{ marginTop: 6 }}
                      label={t("checkout2.buyerName")}
                      required
                      error={fieldErr.buyer}
                      hint={t("checkout.debtNeedsClient")}
                    >
                      <input
                        value={buyerName}
                        maxLength={255}
                        onChange={(e) => {
                          setBuyerName(e.target.value);
                          setFieldErr((er) => ({ ...er, buyer: undefined }));
                        }}
                      />
                    </Field>
                  )}
                </div>
              )}
              {/* Переплата больше не пропадает: она запоминается сдачей за
                  клиентом. Отдали на месте — нажать «Выдать» в Чеках, и она
                  спишется; не отдали (в кассе не было мелочи) — останется
                  видна, пока не отдадут. */}
              {!payFull && Number(prepay || 0) > owedNow && total > 0 && (
                <div className="muted" style={{ fontSize: 13, marginTop: 4 }}>
                  {t("checkout.change")}:{" "}
                  <strong style={{ color: "var(--accent-ink)" }}>
                    {formatMoney(Number(prepay) - owedNow)}
                  </strong>
                  <div style={{ fontSize: 12 }}>{t("checkout.changeHint")}</div>
                </div>
              )}
            </div>
          )}

          {error && <div className="error" role="alert">{error}</div>}
          {/* Нижняя часть панели — «Оформить» — закреплена внизу панели чека
              (sticky): панель прокручивается сама, а кнопка всегда под рукой. */}
          <div className="pos-submit">
          {/* На кнопке — сумма ЗАКАЗА. Когда гасим ещё и долг, под ней строкой
              стоит то, что кассир реально берёт из рук: заказ после зачёта
              сдачи плюс долг. Складывать это в одно число на кнопке нельзя —
              «Оформить · 3 500» по заказу на 1 000 читается как ошибка. */}
          {/* Дата НЕ сбрасывается после продажи — это сделано намеренно, заказы
              задним числом заносят пачкой. Но тогда она обязана быть на виду:
              иначе следующая обычная продажа молча уходит в прошлый месяц, и
              «Финансы» её «теряют» — искать будут в отчёте, а причина в кассе. */}
          {isAdmin && orderDate && orderDate !== todayStr() && (
            <div
              className="error"
              style={{ marginTop: 12, display: "flex", alignItems: "center", gap: 8, justifyContent: "space-between" }}
            >
              <span>{t("checkout.backdatedWarn", { date: formatDate(orderDate) })}</span>
              <button
                type="button"
                className="secondary"
                style={{ padding: "3px 9px", height: "auto", fontSize: 12, whiteSpace: "nowrap" }}
                onClick={() => setOrderDate(todayStr())}
              >
                {t("checkout.backdatedReset")}
              </button>
            </div>
          )}
          <button
            style={{ marginTop: 0, width: "100%", height: 52 }}
            onClick={() => submit()}
            disabled={busy || !cart.length || (!fresh && previewShort && !!previewErr)}
          >
            {busy
              ? t("common.loading")
              : `${t("checkout.submit")} · ${formatMoney(total)}` +
                (isAdmin && orderDate && orderDate !== todayStr()
                  ? ` · ${formatDate(orderDate)}`
                  : "")}
          </button>
          {debtNow > 0 && (
            <p className="muted" style={{ fontSize: 13, margin: "6px 0 0", textAlign: "center" }}>
              {t("checkout.takeNow")}: <strong>{formatMoney(cashNow)}</strong>
            </p>
          )}
          {/* КП: посчитать и распечатать, ничего не списывая и не продавая. */}
          <button
            type="button"
            className="secondary"
            style={{ marginTop: 8, width: "100%" }}
            onClick={saveQuote}
            disabled={busy || !cart.length}
          >
            {t("checkout2.saveQuote")}
          </button>
          </div>
        </div>
      </div>

      {/* Unified configurator: material (резка-toggle) or interior-install service */}
      {cut && (
        <Modal
          title={cut.ownCut ? t("checkout.ownCutTitle") : cut.service ? cut.service.name : cut.material.name}
          onClose={() => setCut(null)}
          footer={
            <>
              <button className="secondary" onClick={() => setCut(null)}>{t("common.cancel")}</button>
              <button
                onClick={addCutting}
                disabled={!!addBlock}
                aria-describedby={addBlock ? "cut-add-reason" : undefined}
                title={cutRunMMissing ? t("checkout.runMetersRequired") : undefined}
              >
                {t("common.add")}
              </button>
            </>
          }
        >
          {/* Четыре способа продажи материала. Раньше вкладок было две, и в
              первую («отрезать кусок») попадали три разных случая — фигурный
              рез, обычный рез и продажа площади без реза; отличались они лишь
              тем, что мастер вписал в поле погонных метров. */}
          {/* Вкладок у рулона нет: способ расчёта определяет ТОВАР, а не выбор
              мастера. Рулон продаётся длиной, и «квадратный метр» или «штучный»
              для него — не выбор, а ошибка. */}
          {/* У ШТУЧНОГО материала способа продажи ровно один: саморез не режут
              ни по стороне, ни по кривой, и «квадратный метр» у него не бывает.
              Показывать четыре вкладки, из которых работает одна, — предлагать
              выбор, которого нет. */}
          {isMatModal && !cutRoll && cutRollMat?.is_roll_material && (
            <>
              <div className="tabs tabs-grid" style={{ marginTop: 0 }} role="group" aria-label={t("checkout.saleMode")}>
                {MODES.map((mode) => {
                  // Продажа целиком возможна, только когда у материала задана
                  // цена за лист. Вкладку всё равно показываем — но неактивной
                  // и с объяснением: заказчик знает свои четыре способа по
                  // именам, и молча пропавший из них читается как поломка.
                  const noPiecePrice = mode === "PIECE" && !(Number(cut.material.piece_price) > 0);
                  return (
                    <button
                      key={mode}
                      className={cut.mode === mode ? "active" : ""}
                      aria-pressed={cut.mode === mode}
                      disabled={noPiecePrice}
                      title={noPiecePrice ? t("checkout.modePieceNoPrice") : undefined}
                      onClick={() => setCut({ ...cut, mode })}
                    >
                      {t(`checkout.mode${mode[0]}${mode.slice(1).toLowerCase()}`)}
                    </button>
                  );
                })}
              </div>
              <p className="muted" style={{ fontSize: 13, margin: "10px 0 16px" }}>
                {t(`checkout.mode${cut.mode[0]}${cut.mode.slice(1).toLowerCase()}Hint`, {
                  unit: cutWholeUnit,
                })}
              </p>
            </>
          )}

          {/* Услуги резки в каталоге нет — говорим об этом здесь, а не после
              оформления: без неё работа мастера в заказ не попадёт вовсе. */}
          {cutNoService && (
            <p style={{ color: "var(--danger-ink)", fontSize: 13, margin: "0 0 10px" }}>
              {isAdmin ? t("checkout.noCutServiceAdmin") : t("checkout.noCutService")}
            </p>
          )}

          {/* Из какой ПАЧКИ берём лист — та же развилка, что «из какого рулона
              режем». Пачки отличаются ценой закупки, и себестоимость строки
              считается по выбранной. Одна пачка — просто подпись: выбирать не
              из чего, а знать, чем сейчас торгуют, полезно. */}
          {cutSheetLots.length > 0 && (
            <div className="field">
              <label>{t("checkout.sheetLotPick")}</label>
              {cutSheetLots.length === 1 ? (
                <p className="muted" style={{ fontSize: 13, margin: 0 }}>
                  {sheetLotLabel(cutSheetLots[0], cutRollMat)}
                </p>
              ) : (
                <select
                  value={cutSheetLotPicked ? cutSheetLotPicked.id : ""}
                  onChange={(e) => setCut({ ...cut, lotId: e.target.value })}
                >
                  {cutSheetLots.map((r, i) => (
                    <option key={r.id} value={r.id}>
                      {sheetLotLabel(r, cutRollMat)}{i === 0 ? ` — ${t("checkout.rollFirst")}` : ""}
                    </option>
                  ))}
                </select>
              )}
            </div>
          )}

          {/* Станок: ЧПУ или лазер. Показываем, только когда станков правда
              несколько — если он один, спрашивать не о чем, и лишний ряд кнопок
              в кассе только мешает. Смена станка подставляет ЕГО ставку. */}
          {/* Сам отрез поперёк рулона в цене метра уже сидит — станок для него
              не спрашиваем. А контурная резка по рулону это отдельная работа:
              её включают галочкой ниже, и вот тогда станок нужен. */}
          {isMatModal && cuttingServices.length > 1 && (cutRoll ? cutRollWorkOn : CUT_MODES.includes(cut.mode) || cut.pieceCut) && (
            <div className="field">
              <label>{t("checkout.cutMachine")}</label>
              <div className="tabs" style={{ marginTop: 0 }} role="group" aria-label={t("checkout.cutMachine")}>
                {cuttingServices.map((s) => (
                  <button
                    key={s.id}
                    className={Number(cut.cutServiceId) === s.id ? "active" : ""}
                    aria-pressed={Number(cut.cutServiceId) === s.id}
                    onClick={() =>
                      setCut({ ...cut, cutServiceId: s.id, cutRate: rateFor(s, cut.material) })
                    }
                  >
                    {s.machine_display || s.name}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Interior-install service: material picker. У гравировки материала
              в строке нет — она считается от площади рисунка; у отходов его
              нет тем более: отход уже списан, второй раз он уйдёт в минус. */}
          {cut.service && !cut.engraving && !cut.waste && (
            <Field label={t("checkout.cutMaterial")}>
              <select
                value={cut.materialId}
                onChange={(e) => {
                  const m = materials.find((x) => x.id === Number(e.target.value));
                  // Цена материала — действующая (договорная клиента, иначе
                  // каталог), вписанная руками — остаётся. Ставка работы —
                  // услуги, её уточнит сервер (эффект `installRateKey`).
                  setCut({
                    ...cut,
                    materialId: e.target.value,
                    matPrice: cut.matPriceEdited
                      ? cut.matPrice
                      : m ? String(contractMaterial(m.id, "SQM") ?? matSqm(m)) : "",
                  });
                }}
              >
                <option value="">—</option>
                {areaMaterials.map((m) => (
                  <option key={m.id} value={m.id} disabled={Number(m.quantity) <= 0}>
                    {m.name} ({matSqm(m)} {t("checkout.perPieceShort", { unit: t("unit.SQM") })}, {t("checkout.stockLeft")} {m.quantity} {t("unit.SQM")}
                    {m.sheets_remaining != null ? ` ≈${Math.round(Number(m.sheets_remaining))} ${t("warehouse.sheetsShort")}` : ""})
                    {Number(m.quantity) <= 0 ? ` — ${t("checkout.outOfStock")}` : ""}
                  </option>
                ))}
              </select>
            </Field>
          )}

          {/* Только резка — материал клиента: станок, сколько отрезано, цена
              резки и что резали. Цену вписывает и складовщик: каталожной у
              чужого материала нет, а звать админа на каждый такой заказ
              незачем (2026-09-04, решение владельца). */}
          {cut.ownCut ? (
            <>
              <p className="muted" style={{ fontSize: 13, marginTop: 0 }}>{t("checkout.ownCutHint")}</p>
              {cuttingServices.length > 1 && (
                <div className="field">
                  <label>{t("checkout.cutMachine")}</label>
                  <div className="tabs" style={{ marginTop: 0 }} role="group" aria-label={t("checkout.cutMachine")}>
                    {cuttingServices.map((s) => (
                      <button
                        key={s.id}
                        className={Number(cut.cutServiceId) === s.id ? "active" : ""}
                        aria-pressed={Number(cut.cutServiceId) === s.id}
                        onClick={() =>
                          setCut({
                            ...cut,
                            cutServiceId: s.id,
                            // Ставка станка — начальное значение; вписанную
                            // руками цену смена станка не стирает.
                            cutRate: Number(s.rate_per_pm) > 0 ? String(s.rate_per_pm) : cut.cutRate,
                          })
                        }
                      >
                        {s.machine_display || s.name}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              <div className="row">
                <Field className="grow" style={{ margin: 0 }} label={<>{t("checkout.ownCutLength")} *</>}>
                  <input
                    type="number"
                    step="any"
                    value={cut.running_meters}
                    onChange={(e) => setCut({ ...cut, running_meters: e.target.value })}
                    autoFocus
                  />
                </Field>
                <Field className="grow" style={{ margin: 0 }} label={<>{t("checkout.ownCutRate")} *</>}>
                  <input
                    type="number"
                    step="any"
                    value={cut.cutRate ?? ""}
                    onChange={(e) => setCut({ ...cut, cutRate: e.target.value })}
                  />
                </Field>
              </div>
              {!(ownCutRate > 0) && (
                <p style={{ color: "var(--danger-ink)", fontSize: 12, margin: "4px 0 0" }}>{t("checkout.ownCutNeedRate")}</p>
              )}
              <Field style={{ marginTop: 10 }} label={t("checkout.ownCutNote")}>
                <input
                  value={cut.note ?? ""}
                  onChange={(e) => setCut({ ...cut, note: e.target.value })}
                  placeholder={t("checkout.ownCutNotePh")}
                />
              </Field>
              {ownCutRunM > 0 && ownCutRate > 0 && (
                <div className="card" style={{ background: "var(--canvas)", padding: 12 }}>
                  <div className="crow">
                    <span className="k">{t("checkout.rateWork")}</span>
                    <span>{ownCutRate} × {ownCutRunM} = {ceilSom(ownCutRate * ownCutRunM)}</span>
                  </div>
                  <div className="crow" style={{ borderTop: "1px solid var(--hairline)", marginTop: 6 }}>
                    <strong>{t("common.total")}</strong>
                    <strong style={{ fontSize: 18 }}>{formatMoney(ceilSom(ownCutRate * ownCutRunM))}</strong>
                  </div>
                </div>
              )}
            </>
          ) : cut.waste ? (
            <>
              <p className="muted" style={{ fontSize: 13, marginTop: 0 }}>{t("checkout.wasteHint")}</p>
              {/* Мерка — первым делом: от неё зависят и поля, и цена. */}
              <div className="field">
                <label>{t("checkout.wasteMeasure")}</label>
                <div className="tabs" style={{ marginTop: 0 }} role="group" aria-label={t("checkout.wasteMeasure")}>
                  {["SQM", "METER", "PIECE", "SHELF"].map((m) => (
                    <button
                      key={m}
                      className={cut.mode === m ? "active" : ""}
                      aria-pressed={cut.mode === m}
                      onClick={() =>
                        setCut(m === "SHELF" ? {
                          // С полки (D-202): каталожной цены нет — цену
                          // вписывают за кусок, поле пустое.
                          ...cut, mode: m, rate: "", leftover: null, pieces: "1",
                          width: "", length: "", amount: "",
                        } : {
                          ...cut, mode: m, leftover: null,
                          // Цена ВСЕГДА пересобирается по каталогу мерки:
                          // «300 за квадрат» и «300 за штуку» — разные деньги,
                          // и оставить прежнее число значило бы посчитать
                          // заказ по чужому прайсу.
                          rate: wasteCatalogue(m),
                          width: "", length: "", amount: "",
                        })
                      }
                    >
                      {t(`checkout.wasteMeasure${m}`)}
                    </button>
                  ))}
                </div>
              </div>
              {cut.mode === "SHELF" ? (
                <ShelfPicker cut={cut} setCut={setCut} inCart={shelfInCart} />
              ) : cut.mode === "SQM" ? (
                <>
                  <div className="row">
                    <Field className="grow" label={t("supply.width")}>
                      <input type="number" step="any" value={cut.width} onChange={(e) => setCut({ ...cut, width: e.target.value, amount: "" })} autoFocus />
                    </Field>
                    <Field className="grow" label={t("supply.length")}>
                      <input type="number" step="any" value={cut.length} onChange={(e) => setCut({ ...cut, length: e.target.value, amount: "" })} />
                    </Field>
                  </div>
                  <p className="muted" style={{ fontSize: 12, marginTop: -6 }}>{t("checkout.sizeHint")}</p>
                  {/* Обрезок бывает и непрямоугольный — тогда площадь считают
                      сами и вписывают сюда, не выдумывая «ширину × длину». */}
                  <Field label={t("checkout.wasteAreaDirect")}>
                    <input
                      type="number"
                      step="any"
                      value={cut.amount ?? ""}
                      onChange={(e) => setCut({ ...cut, amount: e.target.value, width: "", length: "" })}
                    />
                  </Field>
                </>
              ) : (
                <Field label={<>{cut.mode === "METER" ? t("checkout.wasteMetres") : t("checkout.wastePieces")} *</>}>
                  <input
                    type="number"
                    step="any"
                    value={cut.amount ?? ""}
                    onChange={(e) => setCut({ ...cut, amount: e.target.value })}
                    autoFocus
                  />
                </Field>
              )}
              {/* Цена на отходы всегда договорная — её вписывает и складовщик. */}
              {cut.mode !== "SHELF" && (<>
              <div className="field">
                <label>{t("checkout.wasteRate", { unit: wasteUnit })} *</label>
                <input
                  type="number"
                  step="any"
                  value={cut.rate ?? ""}
                  onChange={(e) => setCut({ ...cut, rate: e.target.value })}
                />
                {!(wasteRate > 0) && (
                  <p style={{ color: "var(--danger-ink)", fontSize: 12, margin: "4px 0 0" }}>{t("checkout.wasteNeedRate")}</p>
                )}
              </div>
              <Field label={t("checkout.wasteNote")}>
                <input
                  value={cut.note ?? ""}
                  onChange={(e) => setCut({ ...cut, note: e.target.value })}
                  placeholder={t("checkout.wasteNotePh")}
                />
              </Field>
              {wasteAmount > 0 && wasteRate > 0 && (
                <div className="card" style={{ background: "var(--canvas)", padding: 12 }}>
                  <div className="crow">
                    <span className="k">{t("checkout.wasteAmount")}</span>
                    <strong>{trimQty(wasteAmount)} {wasteUnit}</strong>
                  </div>
                  <div className="crow">
                    <span className="k">{t("checkout.wasteRate", { unit: wasteUnit })}</span>
                    <span>{wasteRate} × {trimQty(wasteAmount)} = {ceilSom(wasteRate * wasteAmount)}</span>
                  </div>
                  <div className="crow" style={{ borderTop: "1px solid var(--hairline)", marginTop: 6 }}>
                    <strong>{t("common.total")}</strong>
                    <strong style={{ fontSize: 18 }}>{formatMoney(ceilSom(wasteRate * wasteAmount))}</strong>
                  </div>
                </div>
              )}
              </>)}
            </>
          ) : cut.engraving ? (
            <>
              <p className="muted" style={{ fontSize: 13, marginTop: 0 }}>{t("checkout.engravingHint")}</p>
              <div className="row">
                <Field className="grow" label={t("supply.width")}>
                  <input type="number" step="any" value={cut.width} onChange={(e) => setCut({ ...cut, width: e.target.value })} autoFocus />
                </Field>
                <Field className="grow" label={t("supply.length")}>
                  <input type="number" step="any" value={cut.length} onChange={(e) => setCut({ ...cut, length: e.target.value })} />
                </Field>
              </div>
              <p className="muted" style={{ fontSize: 12, marginTop: -6 }}>{t("checkout.sizeHint")}</p>
              {/* Деталей и проходов: 4 одинаковые таблички — одна позиция; три
                  прохода по металлу стоят втрое (CALC-02, CALC-04). */}
              <div className="row">
                <Field className="grow" label={t("checkout2.parts")} hint={t("checkout2.partsHint")}>
                  <input
                    type="number" inputMode="numeric" min="1" step="1"
                    value={cut.parts ?? ""}
                    placeholder="1"
                    onChange={(e) => setCut({ ...cut, parts: e.target.value })}
                  />
                </Field>
                <Field className="grow" label={t("checkout2.passes")} hint={t("checkout2.passesHint")}>
                  <input
                    type="number" inputMode="numeric" min="1" max="20" step="1"
                    value={cut.passes ?? ""}
                    placeholder="1"
                    onChange={(e) => setCut({ ...cut, passes: e.target.value })}
                  />
                </Field>
              </div>
              {/* Цена за кв.м — на виду и правится у всех: у крупных заказов
                  она своя («5 000 за квадрат»). */}
              <div className="field">
                <label>{t("checkout.engravingRate")} *</label>
                <input
                  type="number"
                  step="any"
                  value={cut.rate ?? ""}
                  onChange={(e) => setCut({ ...cut, rate: e.target.value, rateEdited: true })}
                />
                {!(engRate > 0) && (
                  <p style={{ color: "var(--danger-ink)", fontSize: 12, margin: "4px 0 0" }}>{t("checkout.engravingNeedRate")}</p>
                )}
              </div>
              <Field label={t("checkout.engravingNote")}>
                <input
                  value={cut.note ?? ""}
                  onChange={(e) => setCut({ ...cut, note: e.target.value })}
                  placeholder={t("checkout.engravingNotePh")}
                />
              </Field>
              <label className="field" style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <input
                  type="checkbox"
                  style={{ width: 20, height: 20, minHeight: 0 }}
                  checked={!!cut.ownMaterial}
                  onChange={(e) => setCut({ ...cut, ownMaterial: e.target.checked })}
                />
                {t("checkout.ownCutTag")}
              </label>
              {cutArea > 0 && engRate > 0 && (
                <div className="card" style={{ background: "var(--canvas)", padding: 12 }}>
                  <div className="crow"><span className="k">{t("checkout.engravingArea")}</span><strong>{cutArea} {t("unit.SQM")}</strong></div>
                  <div className="crow">
                    <span className="k">{t("checkout.engravingRate")}</span>
                    <span>
                      {engRate}{cutPasses > 1 ? ` × ${cutPasses}` : ""} × {cutArea} = {ceilSom(engRate * cutPasses * cutArea)}
                    </span>
                  </div>
                  <div className="crow" style={{ borderTop: "1px solid var(--hairline)", marginTop: 6 }}>
                    <strong>{t("common.total")}</strong>
                    <strong style={{ fontSize: 18 }}>{formatMoney(ceilSom(engRate * cutPasses * cutArea))}</strong>
                  </div>
                </div>
              )}
            </>
          ) : cutRoll ? (
            <>
              {/* Ширина — надпись, а не поле. Мастеру там нечего менять: рулон
                  режут поперёк на всю ширину, и 40 см ширины купить нельзя.
                  Раньше ширина была свободным числом и лезла в расчёт — в чек
                  уезжало «1250 × 2.1», где 2.1 это 1.5 × 1.4. */}
              <p className="muted" style={{ fontSize: 13, marginTop: 0 }}>
                {t("checkout.rollWidthFixed", { width: cutFullWidth })}
              </p>
              {/* Из КАКОГО рулона режем. Один — просто пишем какой; несколько —
                  даём выбрать, но первым ставим початый: его и надо дожечь. */}
              {cutRolls.length > 0 && (
                <div className="field" style={{ marginBottom: 10 }}>
                  <label>{t("checkout.rollPick")}</label>
                  {cutRolls.length === 1 ? (
                    <p className="muted" style={{ fontSize: 13, margin: 0 }}>
                      {rollLabel(cutRolls[0])}
                    </p>
                  ) : (
                    <select
                      value={cutRollPicked ? cutRollPicked.id : ""}
                      onChange={(e) => setCut({ ...cut, rollId: e.target.value })}
                    >
                      {cutRolls.map((r, i) => (
                        <option key={r.id} value={r.id}>
                          {rollLabel(r)}{i === 0 ? ` — ${t("checkout.rollFirst")}` : ""}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              )}
              {/* Второй способ продажи рулона — по кв.м изделия (CALC-10). Есть,
                  только когда у рулона задана цена за кв.м; иначе — одни метры,
                  как раньше. Баннер 1×2 м по 220 сом/кв.м = 440, со склада —
                  вся ширина рулона × 2 м. */}
              {cutRollAreaOk && (
                <>
                  <div className="tabs" style={{ marginTop: 0 }} role="group" aria-label={t("rollArea.modeLabel")}>
                    {["METER", "SQM"].map((mode) => (
                      <button
                        key={mode}
                        type="button"
                        className={(cut.rollMode || "METER") === mode ? "active" : ""}
                        aria-pressed={(cut.rollMode || "METER") === mode}
                        onClick={() => setCut({ ...cut, rollMode: mode })}
                      >
                        {t(mode === "SQM" ? "rollArea.modeSqm" : "rollArea.modeMetre")}
                      </button>
                    ))}
                  </div>
                  <p className="muted" style={{ fontSize: 13, margin: "8px 0 12px" }}>
                    {cutRollByArea
                      ? t("rollArea.hintSqm", { width: cutFullWidth })
                      : t("rollArea.hintMetre")}
                  </p>
                </>
              )}
              {/* У рулона без цены за метр кнопка «Добавить» молча гасла, и
                  складовщик не понимал почему: цену правит только админ. */}
              {!cutRollByArea && !(cutRollRate > 0) && (
                <p style={{ color: "var(--danger-ink)", fontSize: 13, margin: "0 0 8px" }}>
                  {isAdmin ? t("checkout.rollNoPriceAdmin") : t("checkout.rollNoPrice")}
                </p>
              )}
              <div className="row">
                <Field className="grow" style={{ margin: 0 }} label={t("checkout.rollLength")}>
                  <input
                    type="number"
                    step="any"
                    value={cut.length}
                    onChange={(e) => setCut({ ...cut, length: e.target.value })}
                    autoFocus
                  />
                </Field>
                {isAdmin && !cutRollByArea && (
                  <Field className="grow" style={{ margin: 0 }} label={t("checkout.rollRate")}>
                    <input
                      type="number"
                      step="any"
                      value={cut.matPrice ?? ""}
                      onChange={(e) => setCut({ ...cut, matPrice: e.target.value, priceEdited: true })}
                    />
                  </Field>
                )}
                {isAdmin && cutRollByArea && (
                  <Field className="grow" style={{ margin: 0 }} label={t("rollArea.rate")}>
                    <input
                      type="number"
                      step="any"
                      value={cut.sqmPrice ?? String(cutRollMat.price_per_sqm ?? "")}
                      onChange={(e) => setCut({ ...cut, sqmPrice: e.target.value, sqmPriceEdited: true })}
                    />
                  </Field>
                )}
              </div>
              {/* Ширина изделия. У метров — необязательная: заполнили меньше
                  рулона — система посчитает, сколько ушло в обрезок; не
                  заполнили — считаем, что ушло всё. У кв.м изделия — по ней
                  цена, поэтому обязательна. */}
              <Field
                style={{ marginTop: 10 }}
                label={cutRollByArea ? <>{t("rollArea.width")} *</> : t("checkout.usedWidth")}
              >
                {(a) => (
                  <>
                  <input {...a}
                  type="number"
                  step="any"
                  value={cut.usedWidth ?? ""}
                  onChange={(e) => setCut({ ...cut, usedWidth: e.target.value })}
                  placeholder={cutRollByArea ? "" : String(cutFullWidth)}
                />
                  <p className="muted" style={{ fontSize: 12, margin: "4px 0 0" }}>
                  {cutRollByArea
                    ? t("rollArea.widthHint", { width: cutFullWidth })
                    : t("checkout.usedWidthHint", { width: cutFullWidth })}
                </p>
                  </>
                )}
              </Field>
              {cutUsedWidth > cutFullWidth && (
                <p style={{ color: "var(--danger-ink)", fontSize: 13, margin: "-4px 0 8px" }}>
                  {t("checkout.usedWidthTooWide", { width: cutFullWidth })}
                </p>
              )}

              {/* Резка по рулону — как «резать лист» у листового материала:
                  галочка, длина реза и станок. Отдельной строкой заказа, потому
                  что это отдельная работа: сам отрез поперёк в цене метра. */}
              <div className="field" style={{ marginTop: 10 }}>
                <label style={{ display: "flex", gap: 8, alignItems: "center", cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={!!cut.rollCut}
                    onChange={(e) => setCut({ ...cut, rollCut: e.target.checked })}
                    style={{ width: 18, height: 18 }}
                  />
                  {t("checkout.rollCutAdd")}
                </label>
              </div>
              {cutRollWorkOn && (
                <>
                  <div className="row">
                    <Field className="grow" style={{ margin: 0 }} label={t("checkout.runningMeters")}>
                      <input
                        type="number"
                        step="any"
                        value={cut.running_meters}
                        onChange={(e) => setCut({ ...cut, running_meters: e.target.value })}
                      />
                    </Field>
                    {isAdmin && (
                      <Field className="grow" style={{ margin: 0 }} label={t("checkout.cutRateLabel")}>
                        <input
                          type="number"
                          step="any"
                          value={cut.cutRate ?? ""}
                          onChange={(e) => setCut({ ...cut, cutRate: e.target.value, cutRateEdited: true })}
                        />
                      </Field>
                    )}
                  </div>
                  {/* Ставка 0 — работа за бесплатно. У листа об этом уже
                      предупреждают, рулон не исключение. */}
                  {!(cutRollWorkRate > 0) && (
                    <p style={{ color: "var(--danger-ink)", fontSize: 13, margin: "4px 0 0" }}>
                      {isAdmin ? t("checkout.rateMissingAdmin") : t("checkout.rateMissing")}
                    </p>
                  )}
                </>
              )}
              {cutRollLen > 0 && cutRollLeft < 0 && (
                <p style={{ color: "var(--danger-ink)", fontSize: 13, margin: "4px 0 0" }}>
                  {t("checkout.notEnough", {
                    name: cutRollMat.name,
                    need: cutRollLen,
                    left: cutRollMat.metres_remaining,
                    unit: t("unit.METER"),
                  })}
                </p>
              )}
            </>
          ) : cutPiece ? (
            <>
              <div className="row">
                <Field className="grow" style={{ margin: 0 }} label={<>{t("common.quantity")} ({t("checkout.pieceUnit")})</>}>
                  <input type="number" value={cut.qty} onChange={(e) => setCut({ ...cut, qty: e.target.value })} />
                </Field>
                {/* Цена за лист/рулон — на виду и правится прямо здесь, как
                    цена за кв.м у куска. Раньше её в кассе не было вообще:
                    продать лист по особой цене можно было только через
                    справочник, то есть переписав цену всем следующим заказам. */}
                {isAdmin && (
                  <Field className="grow" style={{ margin: 0 }} label={<>{t("checkout.piecePriceLabel", { unit: cutWholeUnit })}</>}>
                    <input
                      type="number"
                      step="any"
                      value={cut.piecePrice ?? ""}
                      onChange={(e) => setCut({ ...cut, piecePrice: e.target.value, priceEdited: true })}
                    />
                  </Field>
                )}
              </div>
              {/* Резка — только у ЛИСТОВОГО материала: саморез и банку клея не
                  режут, и галочка «резать лист» на них предлагала работу,
                  которой не бывает. */}
              {cutMat?.is_roll_material && (
                <label className="field" style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <input
                    type="checkbox"
                    style={{ width: 20, height: 20, minHeight: 0 }}
                    checked={!!cut.pieceCut}
                    onChange={(e) => setCut({ ...cut, pieceCut: e.target.checked })}
                  />
                  {t("checkout.addCutting")}
                </label>
              )}
              {cut.pieceCut && (
                <>
                  <div className="field">
                    <label>{t("checkout.runningMeters")}</label>
                    <input
                      type="number"
                      step="any"
                      value={cut.running_meters}
                      onChange={(e) => setCut({ ...cut, running_meters: e.target.value })}
                      autoFocus
                    />
                    <p className="muted" style={{ fontSize: 12, margin: "4px 0 0" }}>{t("checkout.pieceCutHint")}</p>
                    {cutRunMMissing && (
                      <p style={{ color: "var(--danger-ink)", fontSize: 12, margin: "4px 0 0" }}>
                        {t("checkout.runMetersRequired")}
                      </p>
                    )}
                  </div>
                  {isAdmin && (
                    <Field label={t("checkout.cutRateLabel")}>
                      <input type="number" step="any" value={cut.cutRate ?? ""} onChange={(e) => setCut({ ...cut, cutRate: e.target.value, cutRateEdited: true })} />
                    </Field>
                  )}
                </>
              )}
            </>
          ) : (
            <>
              <div className="row">
                <Field className="grow" label={t("supply.width")}>
                  <input type="number" step="any" value={cut.width} onChange={(e) => setCut({ ...cut, width: e.target.value })} />
                </Field>
                <Field className="grow" label={t("supply.length")}>
                  <input type="number" step="any" value={cut.length} onChange={(e) => setCut({ ...cut, length: e.target.value })} />
                </Field>
              </div>
              <p className="muted" style={{ fontSize: 12, marginTop: -6 }}>{t("checkout.sizeHint")}</p>
              {/* «Деталей, шт»: 12 одинаковых деталей — одна позиция, а не двенадцать.
                  Площадь и длина реза умножаются на число деталей. */}
              {isMatModal && CUT_MODES.includes(cut.mode) && (
                <Field label={t("checkout2.parts")} hint={t("checkout2.partsHint")}>
                  <input
                    type="number" inputMode="numeric" min="1" step="1"
                    value={cut.parts ?? ""}
                    placeholder="1"
                    onChange={(e) => setCut({ ...cut, parts: e.target.value })}
                  />
                </Field>
              )}
              {/* Длина кривой — только у фигурного реза. У обычного её вводить
                  не нужно: в рез идёт одна сторона куска, и система берёт её
                  сама из «Длины». */}
              {isMatModal && cut.mode === "CURVE" && (
                <div className="field">
                  <label>{t("checkout.runningMeters")} *</label>
                  <input
                    type="number"
                    step="any"
                    value={cut.running_meters}
                    onChange={(e) => setCut({ ...cut, running_meters: e.target.value })}
                  />
                  <p className="muted" style={{ fontSize: 12, margin: "4px 0 0" }}>{t("checkout.runMetersHint")}</p>
                  {/* Пустое поле — не «работа бесплатно», а незаполненная
                      обязательная величина: об этом говорим красным и держим
                      кнопку «Добавить» закрытой. */}
                  {cutRunMMissing && (
                    <p style={{ color: "var(--danger-ink)", fontSize: 12, margin: "4px 0 0" }}>
                      {t("checkout.runMetersRequired")}
                    </p>
                  )}
                </div>
              )}
              {isMatModal && cut.mode === "SIDE" && cutRunM > 0 && (
                <p className="muted" style={{ fontSize: 12, margin: "0 0 12px" }}>
                  {t("checkout.sideAuto", { value: cutRunM })}
                </p>
              )}
              {/* Откуда ставка работы: матрица или коэффициент толщины. */}
              {isMatModal && cutWorkOn && (cut.rateSource?.startsWith("matrix") || cut.rateCoef) && (
                <p className="muted" style={{ fontSize: 12, margin: "0 0 8px" }}>
                  {cut.rateSource?.startsWith("matrix")
                    ? t("checkout2.rateFromMatrix")
                    : t("checkout2.rateCoef", { n: formatNumber(cut.rateCoef, { max: 3 }) })}
                </p>
              )}
              {/* Admin-only: override catalogue prices at sale time */}
              {isAdmin && (
                <div className="row">
                  <Field className="grow" style={{ margin: 0 }} label={t("checkout.matPriceLabel")}>
                    <input type="number" step="any" value={cut.matPrice ?? ""} onChange={(e) => setCut({ ...cut, matPrice: e.target.value, matPriceEdited: true })} />
                  </Field>
                  {cutWorkOn && (
                    <Field
                      className="grow"
                      style={{ margin: 0 }}
                      // Монтаж считается за кв.м, а не за пог.м реза (Q-5).
                      label={
                        cut.service && !cut.service.uses_running_meter
                          ? t("checkout.installRateLabel")
                          : t("checkout.cutRateLabel")
                      }
                    >
                      <input type="number" step="any" value={cut.cutRate ?? ""} onChange={(e) => setCut({ ...cut, cutRate: e.target.value, cutRateEdited: true })} />
                    </Field>
                  )}
                </div>
              )}
            </>
          )}

          {/* Live total */}
          {cutRoll && cutRollLen > 0 && (
            <div className="card" style={{ background: "var(--canvas)", padding: 12 }}>
              <div className="crow">
                <span className="k">{t("checkout.rateMaterial")}</span>
                {cutRollByArea ? (
                  <span>
                    {cutUsedWidth > 0 ? cutUsedWidth : "—"} × {cutRollLen} = {cutRollProdArea} {t("unit.SQM")}
                    {" × "}{cutRollSqmRate} = {cutRollMatTotal}
                  </span>
                ) : (
                  <span>{cutRollRate} × {cutRollLen} = {cutRollTotal}</span>
                )}
              </div>
              {/* Сколько уйдёт со склада: у кв.м изделия это не его площадь, а
                  вся ширина рулона × длина. */}
              {cutRollByArea && (
                <div className="crow">
                  <span className="muted" style={{ fontSize: 12 }}>
                    {t("rollArea.stockOut", { width: cutFullWidth, len: cutRollLen, area: cutRollStockArea })}
                  </span>
                </div>
              )}
              {/* Работа реза — отдельной строкой, как она уйдёт и в чек. */}
              {cutRollWorkOn && (
                <div className="crow">
                  <span className="k">{t("checkout.rateWork")}</span>
                  <span>{cutRollWorkRate} × {cutRollRunM} = {cutRollWork}</span>
                </div>
              )}
              <div className="crow" style={{ borderTop: "1px solid var(--hairline)", marginTop: 6 }}>
                <strong>{t("common.total")}</strong>
                <strong style={{ fontSize: 18 }}>{formatMoney(cutRollMatTotal + cutRollWork)}</strong>
              </div>
              {/* Сколько ушло в отход — на виду в момент продажи, а не потом
                  в отчёте: здесь ещё можно передумать и отрезать иначе. */}
              {cutOffcut > 0 && (
                <div className="crow" style={{ paddingTop: 6 }}>
                  <span className="muted" style={{ fontSize: 12 }}>
                    {t("checkout.offcut", {
                      w: +(cutFullWidth - cutUsedWidth).toFixed(2),
                      len: cutRollLen,
                      area: cutOffcut,
                    })}
                  </span>
                </div>
              )}
              {cutRollMat.metres_remaining != null && (
                <div className="crow" style={{ paddingTop: 6 }}>
                  <span className="muted" style={{ fontSize: 12 }}>
                    {cutRollPicked
                      ? t("checkout.rollLeftAfterOne", {
                          roll: cutRollPicked.code || `№${cutRollPicked.id}`,
                          n: cutRollLeft.toFixed(2),
                        })
                      : t("checkout.rollLeftAfter", { n: cutRollLeft.toFixed(2) })}
                  </span>
                </div>
              )}
            </div>
          )}
          {!cutRoll && ((cutPiece && Number(cut.qty) > 0) || (!cutPiece && cutArea > 0 && cutMat)) && (
            <div className="card" style={{ background: "var(--canvas)", padding: 12 }}>
              {cutPiece ? (
                <>
                  {/* Строка «подпись — расчёт», как в режимах по площади ниже.
                      Раньше здесь болталось одинокое «4381 сом × 1» слева, без
                      пары справа, и итог не читался как продолжение строки. */}
                  <div className="crow">
                    <span className="k">
                      {/* Подпись строки — с заглавной, как «Площадь» и
                          «Материал» в соседних режимах. */}
                      {cutWholeUnit.charAt(0).toUpperCase() + cutWholeUnit.slice(1)}
                      {cutPieceWholesale && (
                        <span className="badge ok" style={{ marginLeft: 6 }}>{t("checkout.wholesale")}</span>
                      )}
                    </span>
                    <span>{cutPieceUnit} × {cutPieceQty} = {ceilSom(cutPieceTotal)}</span>
                  </div>
                  {cutWholePrice > 0 && cutWholeMin > 0 && (
                    <div className="crow" style={{ paddingTop: 0 }}>
                      <span className="muted" style={{ fontSize: 12 }}>
                        {t("checkout.wholesaleFrom", { n: cutWholeMin, price: cutWholePrice })}
                      </span>
                    </div>
                  )}
                  {cut.pieceCut && cutPieceWork > 0 && (
                    <div className="crow">
                      <span className="k">{t("checkout.rateWork")}</span>
                      <span>{cutPieceRate} × {cutPieceRunM} = {ceilSom(cutPieceWork)}</span>
                    </div>
                  )}
                </>
              ) : (
                <>
                  <div className="crow"><span className="k">{t("supply.area")}</span><strong>{cutArea} {t("unit.SQM")}</strong></div>
                  {/* Строку «Работа» показываем и при нулевой ставке — красным:
                      раньше она просто исчезала, и складовщик не видел, что
                      самая дорогая работа цеха уходит бесплатно. */}
                  {cutWorkOn && (
                    <div className="crow"><span className="k">{t("checkout.rateWork")}</span><span>{cutWorkRate} × {cutRunM} = {ceilSom(cutWork)}</span></div>
                  )}
                  {cutRateMissing && (
                    <p style={{ color: "var(--danger-ink)", fontSize: 12, margin: "0 0 6px" }}>
                      {t(isAdmin ? "checkout.rateMissingAdmin" : "checkout.rateMissing")}
                    </p>
                  )}
                  <div className="crow"><span className="k">{t("checkout.rateMaterial")}</span><span>{cutMatSqm} × {cutArea} = {ceilSom(cutMaterialSum)}</span></div>
                  {cutPriceMissing && (
                    <p style={{ color: "var(--danger-ink)", fontSize: 12, margin: "0 0 6px" }}>
                      {t(isAdmin ? "checkout.priceMissingAdmin" : "checkout.priceMissing")}
                    </p>
                  )}
                </>
              )}
              <div className="crow" style={{ borderTop: "1px solid var(--hairline)", marginTop: 6 }}>
                <strong>{t("common.total")}</strong>
                <strong style={{ fontSize: 18 }}>{formatMoney(cutTotal)}</strong>
              </div>
              {/* Нехватка остатка была видна только при отправке заказа: кассир
                  собирал весь чек, выбирал клиента и способ оплаты — и лишь
                  тогда получал «Недостаточно «Акрил 3мм»». Говорим сразу, в той
                  же строке, где посчитали площадь. */}
              {cutShort > 0 && (
                <div className="crow" style={{ paddingTop: 6 }}>
                  <span style={{ color: "var(--danger-ink)", fontSize: 13 }}>
                    {t("checkout.notEnough", {
                      name: cutMat?.name,
                      need: cutNeed,
                      left: cutLeft,
                      unit: t("unit.SQM"),
                    })}
                  </span>
                </div>
              )}
            </div>
          )}
          {addBlock && (
            <p className="disabled-reason" id="cut-add-reason" role="status">
              {t(`checkout.block.${addBlock}`)}
            </p>
          )}
        </Modal>
      )}

      {receipt && (
        <Modal
          title={`${t("checkout.receipt")} №${receipt.order_number}`}
          onClose={() => setReceipt(null)}
          footer={
            <>
              {/* Печать и выдача сдачи — здесь же, сразу после оформления:
                  раньше ради них надо было идти в «Чеки» и искать только что
                  созданный чек. Сдачу выдаёт админ (так и в «Чеках»). */}
              <button type="button" className="secondary" onClick={() => setPrinting(receipt)}>
                <Icon name="printer" size={16} /> {t("print.print")}
              </button>
              {Number(receipt.change_due) > 0 && isAdmin && (
                <button type="button" className="secondary" onClick={() => setGivingChange(receipt)}>
                  {t("receipts.changeGive")}
                </button>
              )}
              <button type="button" onClick={() => setReceipt(null)}>{t("common.close")}</button>
            </>
          }
        >
          {/* Кому оформлен чек. Кассир набирал имя и телефон на ходу, и по
              окну чека должен видеть, на какую карточку лёг заказ. */}
          {receiptClient && (
            <div className="crow">
              <span className="k">{t("checkout.client")}</span>
              <span>
                <strong>{receiptClient.name || "—"}</strong>
                {receiptClient.phone && <span className="muted"> · {receiptClient.phone}</span>}
              </span>
            </div>
          )}
          {/* Телефон уже записан за другим человеком: заказ ушёл на ЕГО карточку,
              а введённое имя сервер не принял. Об этом нельзя молчать — иначе
              долг и история лягут не на того, кого имел в виду кассир. */}
          {receipt.client_name_mismatch && (
            <div className="callout" role="alert">
              <strong>{t("checkout.nameMismatch", { name: receipt.client_name || receiptClient?.name || "" })}</strong>
            </div>
          )}
          {/* Строки — с единицей и ценой, суммы — целыми сомами, как в печатной
              форме и в списке чеков; «Акрил 3мм × 0.554» и «831.00 сом» ничего
              не объясняли. Ниже — что приняли, сдача и долг: это то, что
              кассир должен увидеть сразу после оформления. */}
          {receipt.items.map((it) => (
            <div className="crow" key={it.id}>
              <span>
                {itemTitle(it, t)}
                <span className="muted">
                  {" "}× {trimQty(it.quantity)} {it.unit_code ? t(`unit.${it.unit_code}`) : it.unit_label || ""}
                  {" "}· {trimQty(it.price_per_item)} {t("checkout.perPieceShort", { unit: it.unit_code ? t(`unit.${it.unit_code}`) : it.unit_label || "" })}
                  {it.executor_name ? ` · ${it.executor_name}` : ""}
                </span>
              </span>
              <span>
                {lineRuled(it) && <s className="muted">{somFmt(it.catalog_total)}</s>}{" "}
                {somFmt(it.line_total)}
              </span>
            </div>
          ))}
          {/* Правила прайса: сколько было бы по каталогу и что сработало. */}
          {receiptRuled(receipt) && (
            <div className="crow" style={{ borderTop: "1px solid var(--hairline)", marginTop: 8 }}>
              <span className="k">
                {t("checkout.catalogTotal")}
                <span className="muted" style={{ display: "block", fontSize: 12 }}>{rulesLabel(receipt, t)}</span>
              </span>
              <s className="muted">{somFmt(receipt.catalog_total)}</s>
            </div>
          )}
          <div className="crow" style={{ borderTop: "1px solid var(--hairline)", marginTop: 8 }}>
            <strong>{t("common.total")}</strong><strong>{somFmt(receipt.total_price)}</strong>
          </div>
          {Number(receipt.amount_paid) > 0 && (
            <div className="crow"><span className="k">{t("print.paid")}</span><span>{somFmt(receipt.amount_paid)}</span></div>
          )}
          {/* Отдельной строкой: иначе «оплачено 3 000» по заказу, за который
              принесли 2 000, выглядит как ошибка кассы. */}
          {Number(receipt.change_applied) - Number(receipt.advance_applied || 0) > 0 && (
            <div className="crow">
              <span className="k">{t("checkout.changeUsed")}</span>
              <span>{somFmt(Number(receipt.change_applied) - Number(receipt.advance_applied || 0))}</span>
            </div>
          )}
          {/* Зачтено из аванса клиента (волна 2): касса не двигалась. */}
          {Number(receipt.advance_applied) > 0 && (
            <div className="crow">
              <span className="k">{t("checkout2.advanceUsed")}</span>
              <span>{somFmt(receipt.advance_applied)}</span>
            </div>
          )}
          {/* Долг закрыт вместе с заказом — это отдельные деньги, и кассир
              должен видеть, что они приняты (или что принять не вышло). */}
          {Number(receipt.debt_paid) > 0 && (
            <div className="crow">
              <span className="k">{t("checkout.debtPaid")}</span>
              <strong>{somFmt(receipt.debt_paid)}</strong>
            </div>
          )}
          {receipt.debt_error && (
            <p className="muted" style={{ fontSize: 12, color: "var(--danger-ink)" }}>
              {receipt.debt_error}
            </p>
          )}
          {Number(receipt.change_due) > 0 && (
            <div className="crow">
              <span className="k">{t("checkout.change")}</span>
              <strong style={{ color: "var(--accent-ink)" }}>{somFmt(receipt.change_due)}</strong>
            </div>
          )}
          {Number(receipt.debt) > 0 && (
            <div className="crow">
              <span className="k">{t("receipts.debt")}</span>
              <strong style={{ color: "var(--danger-ink)" }}>{somFmt(receipt.debt)}</strong>
            </div>
          )}
          <div className="crow"><span className="k">{t("receipts.status")}</span><PaymentBadge status={receipt.payment_status} /></div>
          {receipt.payment_status === "PENDING" && receipt.payment_url && (
            <>
              {receipt.payment_qr && (
                <div style={{ textAlign: "center", marginTop: 14 }}>
                  <img src={receipt.payment_qr} alt="QR" style={{ width: 200, height: 200, borderRadius: "var(--r-lg)" }} />
                  <div className="muted" style={{ fontSize: 13 }}>{t("checkout.scanQr")}</div>
                </div>
              )}
              <a className="btn" href={receipt.payment_url} target="_blank" rel="noreferrer" style={{ width: "100%", marginTop: 10, textAlign: "center" }}>{t("checkout.payOnline")}</a>
            </>
          )}
        </Modal>
      )}

      {printing && <PrintDocs receipt={printing} onClose={() => setPrinting(null)} />}
      {quotesOpen && (
        <QuotesModal
          onClose={() => setQuotesOpen(false)}
          onLoad={loadQuote}
          onPrint={(q) => setQuotePrint(q)}
        />
      )}
      {quotePrint && <PrintQuote quote={quotePrint} onClose={() => setQuotePrint(null)} />}

      {givingChange && (
        <GiveChangeModal
          receipt={givingChange}
          onClose={() => setGivingChange(null)}
          onGiven={() => {
            const id = givingChange.id;
            setGivingChange(null);
            // Окно чека показывает остаток сдачи — перечитываем.
            api
              .get(`/sales/receipts/${id}/`)
              .then((r) => setReceipt((prev) => (prev && prev.id === id ? { ...prev, ...r.data } : prev)))
              .catch(() => {});
          }}
        />
      )}
    </>
  );
}
