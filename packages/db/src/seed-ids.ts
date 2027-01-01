/**
 * معرفات ثابتة (UUIDv7-شكل) تُستخدم في الـ Seed والاختبارات.
 * البادئة 00000000-0000-7000-8000- تجعلها مقروءة وقابلة للتتبع.
 */
export const sid = (n: number): string =>
  `00000000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;

export const T = {
  TENANT: sid(1),
  TENANT_OTHER: sid(2), // مستأجر ثانٍ للاختبارات فقط (لا يُزرع في الـ Seed)
  BRANCH_RUH: sid(2),
  BRANCH_JED: sid(3),
  BRANCH_OTHER: sid(4),

  // الأدوار
  ROLE_OWNER: sid(10),
  ROLE_GENERAL_MANAGER: sid(11),
  ROLE_BRANCH_MANAGER: sid(12),
  ROLE_RECEPTIONIST: sid(13),
  ROLE_CASHIER: sid(14),
  ROLE_ACCOUNTANT: sid(15),
  ROLE_HOUSEKEEPING: sid(16),
  ROLE_MAINTENANCE: sid(17),
  ROLE_AUDITOR: sid(18),
  ROLE_RECEPTION_MANAGER: sid(19),
  ROLE_HOUSEKEEPING_SUPERVISOR: sid(20),
  ROLE_CLEANER: sid(21),
  ROLE_MAINTENANCE_TECH: sid(22),

  // المستخدمون
  USER_OWNER: sid(20),
  USER_GM: sid(21),
  USER_BM_RUH: sid(22),
  USER_BM_JED: sid(23),
  USER_RECEPTION_RUH: sid(24),
  USER_RECEPTION_JED: sid(25),
  USER_CASHIER_RUH: sid(26),
  USER_ACCOUNTANT: sid(27),
  USER_HOUSEKEEPING_RUH: sid(28),
  USER_MAINTENANCE_RUH: sid(29),
  USER_AUDITOR: sid(30),
  USER_OWNER_OMER: sid(31),

  // المنشآت
  BUILDING_RUH: sid(40),
  BUILDING_JED: sid(41),
  FLOOR_RUH_1: sid(42),
  FLOOR_RUH_2: sid(43),
  FLOOR_RUH_3: sid(44),
  FLOOR_JED_1: sid(45),
  FLOOR_JED_2: sid(46),

  UNIT_TYPE_STANDARD: sid(50),
  UNIT_TYPE_DELUXE: sid(51),
  UNIT_TYPE_SUITE: sid(52),
  UNIT_TYPE_STUDIO: sid(53),
  UNIT_TYPE_ONE_BED: sid(54),
  UNIT_TYPE_TWO_BED: sid(55),

  AMENITY_WIFI: sid(60),
  AMENITY_AC: sid(61),
  AMENITY_TV: sid(62),
  AMENITY_KITCHEN: sid(63),
  AMENITY_PARKING: sid(64),
  AMENITY_BREAKFAST: sid(65),
  AMENITY_WASHER: sid(66),
  AMENITY_BALCONY: sid(67),

  TAX_RUH: sid(70),
  TAX_JED: sid(71),

  RATE_STANDARD: sid(72),
  RATE_DELUXE: sid(73),
  RATE_SUITE: sid(74),
  RATE_STUDIO: sid(75),
  RATE_ONE_BED: sid(76),
  RATE_TWO_BED: sid(77),

  SEASON_RAMADAN: sid(78),
  SEASON_EID: sid(79),
  SEASON_WEEKEND: sid(925), // موسم نهاية الأسبوع (الخميس/الجمعة) — المرحلة 3
  PROMO_WEEKEND: sid(80),
  PROMO_LONG_STAY: sid(81),
  PROMO_SUMMER: sid(926), // عرض الصيف — المرحلة 3

  // خطط أسعار شهرية/سنوية (المرحلة 3)
  RATE_STANDARD_MONTHLY: sid(920),
  RATE_DELUXE_MONTHLY: sid(921),
  RATE_STUDIO_MONTHLY: sid(922),
  RATE_SUITE_YEARLY: sid(923),
  RATE_TWO_BED_MONTHLY: sid(924),

  SOURCES: {
    direct: sid(82),
    website: sid(83),
    booking_platform: sid(84),
    agency: sid(85),
    company: sid(86),
    phone: sid(87),
    walk_in: sid(88),
    other: sid(89),
  },
  PURPOSES: {
    tourism: sid(90),
    business: sid(91),
    treatment: sid(92),
    visiting: sid(93),
    event: sid(94),
    other: sid(95),
  },
  PAYMENT_METHODS: {
    cash: sid(96),
    mada: sid(97),
    visa: sid(98),
    mastercard: sid(99),
    bank_transfer: sid(100),
    online: sid(101),
    credit: sid(102),
  },

  TEMPLATE_CHECKIN: sid(103),
  TEMPLATE_INVOICE: sid(104),
  TEMPLATE_CHECKOUT: sid(105),

  SETTING_TENANT_LOCALE: sid(106),
  SETTING_BRANCH_CHECKIN: sid(107),
  SETTING_BRANCH_INVOICE: sid(108),

  CASHBOX_RUH: sid(109),
  CASHBOX_JED: sid(110),

  // العملاء
  GUEST_1: sid(200),
  GUEST_2: sid(201),
  GUEST_3: sid(202),
  GUEST_4: sid(203),
  GUEST_5: sid(204),
  GUEST_6: sid(205),
  GUEST_7: sid(206),
  GUEST_8: sid(207),
  GUEST_9: sid(208),
  GUEST_10: sid(209),
  GUEST_11: sid(210),
  GUEST_12: sid(211),
  GUEST_13: sid(212),
  GUEST_14: sid(213),
  GUEST_15: sid(214),
  GUEST_16: sid(215),
  GUEST_17: sid(216),
  GUEST_18: sid(217),
  GUEST_19: sid(218),
  GUEST_20: sid(219),

  COMPANY_1: sid(240),
  COMPANY_2: sid(241),
  CONTRACT_1: sid(242),
  CONTRACT_2: sid(243),
  BLACKLIST_1: sid(244),

  // الموردون (المرحلة 4)
  SUPPLIER_1: sid(246),
  SUPPLIER_2: sid(247),
  SUPPLIER_3: sid(248),

  UNIT_RUH_101: sid(300),
  UNIT_RUH_102: sid(301),
  UNIT_RUH_103: sid(302),
  UNIT_RUH_104: sid(303),
  UNIT_RUH_105: sid(304),
  UNIT_RUH_106: sid(305),
  UNIT_RUH_107: sid(306),
  UNIT_RUH_108: sid(307),
  UNIT_RUH_109: sid(308),
  UNIT_RUH_110: sid(309),
  UNIT_RUH_111: sid(310),
  UNIT_RUH_112: sid(311),
  UNIT_RUH_201: sid(312),
  UNIT_JED_101: sid(336),
  UNIT_JED_102: sid(337),
  UNIT_JED_103: sid(338),
  UNIT_JED_104: sid(339),

  RES_ARRIVAL_RUH_1: sid(400),
  RES_ARRIVAL_RUH_2: sid(401),
  RES_DEPART_RUH: sid(402),
  RES_INHOUSE_RUH_1: sid(403),
  RES_INHOUSE_RUH_2: sid(404),
  RES_CHECKED_OUT_RUH: sid(405),
  RES_FUTURE_RUH: sid(406),
  RES_CANCELLED_RUH: sid(407),
  RES_NOSHOW_RUH: sid(408),
  RES_ARRIVAL_JED: sid(409),
  RES_INHOUSE_JED: sid(410),
  RES_CHECKED_OUT_JED: sid(411),
  RES_GROUP_RUH: sid(412),
  RES_TENTATIVE_JED: sid(413),
  RES_ARRIVAL_RUH_DEPOSIT: sid(414),
  RES_OVERDUE_RUH: sid(415),

  STAY_DEPART_RUH: sid(460),
  STAY_INHOUSE_RUH_1: sid(461),
  STAY_INHOUSE_RUH_2: sid(462),
  STAY_CHECKED_OUT_RUH: sid(463),
  STAY_INHOUSE_JED: sid(464),
  STAY_CHECKED_OUT_JED: sid(465),
  STAY_OVERDUE_RUH: sid(466),

  FOLIO_CHECKED_OUT_RUH: sid(480),
  FOLIO_INHOUSE_RUH_1: sid(481),
  FOLIO_ARRIVAL_RUH_1: sid(482),
  FOLIO_CHECKED_OUT_JED: sid(483),
  FOLIO_INHOUSE_JED: sid(484),
  FOLIO_ARRIVAL_RUH_DEPOSIT: sid(485),

  INVOICE_CHECKED_OUT_RUH: sid(550),
  INVOICE_CHECKED_OUT_JED: sid(551),
  INVOICE_DRAFT_RUH: sid(552),

  DEPOSIT_ARRIVAL_RUH: sid(540),

  RECEIPT_VOUCHER_1: sid(590),
  RECEIPT_VOUCHER_2: sid(591),
  RECEIPT_VOUCHER_3: sid(592),
  RECEIPT_VOUCHER_4: sid(593),
  PAYMENT_VOUCHER_1: sid(600),
  ORDER_VOUCHER_1: sid(610),

  SHIFT_RUH_CLOSED: sid(680),
  SHIFT_RUH_OPEN: sid(681),
  SHIFT_JED_OPEN: sid(682),

  EXPENSE_1: sid(700),

  HK_TASK_1: sid(710),
  HK_TASK_2: sid(711),
  HK_TASK_3: sid(712),
  MAINT_TICKET_1: sid(720),
  MAINT_TICKET_2: sid(721),

  INTEGRATION_ELM: sid(730),
  INTEGRATION_TOURISM: sid(731),
  INTEGRATION_PAYMENT: sid(732),
  INTEGRATION_SMS: sid(733),

  NOTIFICATION_1: sid(750),
  NOTIFICATION_2: sid(751),
  AUDIT_1: sid(760),
  WEBHOOK_1: sid(770),
  DOMAIN_EVENT_1: sid(790),
} as const;

export const SEED_PASSWORD = process.env.MALAZ_SEED_PASSWORD ?? 'Malaz@1234';
