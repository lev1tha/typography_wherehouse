"""Предпросмотр кассы: строки чека по позициям корзины и клиент, найденный по
телефону (Q-3, Q-4 из docs/user-guide/QUESTIONS.md).

Q-3: строки корзины касса считала сама и расходилась с «Итого» сервера.
Теперь каждая строка предпросмотра несёт `position` — номер позиции запроса,
и касса показывает в строке корзины сумму сервера.

Q-4: клиент, набранный в кассе телефоном без выбора из подсказки, в
предпросмотре не определялся — итог шёл без его скидки, а чек ложился на него
со скидкой.
"""
from decimal import Decimal as D

from clients.models import Client
from sales.models import Receipt
from sales.tests_calc_base import CalcBase


class PreviewPositionsTests(CalcBase):
    def test_each_line_carries_cart_position(self):
        items = [
            self.cut(self.acr3, "0.6", "0.4", "2"),  # работа + материал
            {"type": "MATERIAL", "material": self.forex3.id, "quantity": 2, "mode": "PIECE"},
        ]
        r = self.preview(items)
        self.assertEqual(r.status_code, 200, r.data)
        positions = sorted(i["position"] for i in r.data["items"])
        self.assertEqual(positions, [0, 0, 1])

    def test_lines_by_position_sum_to_total(self):
        self.settings_(min_line_amount=500)
        items = [
            self.cut(self.acr3, "0.3", "0.2", "1"),
            {"type": "MATERIAL", "material": self.forex3.id, "quantity": 1, "mode": "PIECE"},
        ]
        r = self.preview(items, client_id=self.regular.id)
        self.assertEqual(r.status_code, 200, r.data)
        by_pos = {}
        for it in r.data["items"]:
            by_pos[it["position"]] = by_pos.get(it["position"], D("0")) + D(str(it["line_total"]))
        self.assertEqual(sum(by_pos.values()), D(str(r.data["total_price"])))

    def test_preview_saves_nothing(self):
        before = Receipt.objects.count()
        self.preview([{"type": "MATERIAL", "material": self.forex3.id, "quantity": 1, "mode": "PIECE"}])
        self.assertEqual(Receipt.objects.count(), before)


class PreviewPhoneClientTests(CalcBase):
    ITEMS = [{"type": "MATERIAL", "material": "FOREX", "quantity": 2, "mode": "PIECE"}]

    def items(self):
        return [{**self.ITEMS[0], "material": self.forex3.id}]

    def test_phone_of_known_client_applies_discount_in_preview(self):
        inline = {"type": "PHYSICAL", "full_name": "Постоянный", "phone": self.regular.phone}
        r = self.preview(self.items(), client=inline)
        self.assertEqual(r.status_code, 200, r.data)
        self.assertEqual(r.data["client"], self.regular.id)
        self.assertEqual(D(str(r.data["discount_percent"])), D("5"))
        self.assertFalse(r.data["client_name_mismatch"])

        # Сумма предпросмотра = сумма чека, оформленного тем же телефоном.
        done = self.co(self.items(), client=inline)
        self.assertEqual(done.status_code, 201, done.data)
        self.assertEqual(D(str(done.data["total_price"])), D(str(r.data["total_price"])))
        self.assertEqual(done.data["client"], self.regular.id)

    def test_store_keeper_preview_uses_card_discount_too(self):
        inline = {"type": "PHYSICAL", "full_name": "Постоянный", "phone": self.regular.phone}
        r = self.preview(self.items(), user=self.store, client=inline)
        self.assertEqual(r.status_code, 200, r.data)
        self.assertEqual(D(str(r.data["discount_percent"])), D("5"))

    def test_other_name_is_flagged(self):
        inline = {"type": "PHYSICAL", "full_name": "Совсем другой", "phone": self.regular.phone}
        r = self.preview(self.items(), client=inline)
        self.assertEqual(r.status_code, 200, r.data)
        self.assertTrue(r.data["client_name_mismatch"])

    def test_unknown_phone_creates_nobody(self):
        before = Client.objects.count()
        inline = {"type": "PHYSICAL", "full_name": "Новый", "phone": "+996700123456"}
        r = self.preview(self.items(), client=inline)
        self.assertEqual(r.status_code, 200, r.data)
        self.assertIsNone(r.data["client"])
        self.assertEqual(D(str(r.data["discount_percent"])), D("0"))
        self.assertEqual(Client.objects.count(), before)

    def test_preview_does_not_write_referrer(self):
        inline = {
            "type": "PHYSICAL", "full_name": "Иванов", "phone": self.ivan.phone,
            "referred_by": self.regular.id,
        }
        r = self.preview(self.items(), client=inline)
        self.assertEqual(r.status_code, 200, r.data)
        self.ivan.refresh_from_db()
        self.assertIsNone(self.ivan.referred_by_id)
