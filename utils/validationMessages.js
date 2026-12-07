/**
 * ترجمة أخطاء التحقق (Joi) إلى رسائل عربية واضحة تقول للمستخدم يعمل إيه.
 * الهدف: ما توصلش رسائل زي "items[1].price must be greater than or equal to 0"
 * أو "Value must be less than or equal to 50" للواجهة.
 */

// أسماء الحقول كما تظهر للمستخدم
const FIELD_LABELS = {
    modelNumber: 'رقم الموديل',
    name: 'الاسم',
    quantity: 'الكمية',
    qty: 'الكمية',
    qtyDelta: 'الكمية',
    price: 'السعر',
    costPrice: 'سعر التكلفة',
    minQuantity: 'حد التنبيه',
    category: 'الفئة',
    customer: 'العميل',
    sellerName: 'اسم البائع',
    clientName: 'اسم العميل',
    clientId: 'العميل',
    representativeId: 'المندوب',
    supplierId: 'المورد',
    supplier: 'المورد',
    itemId: 'الصنف',
    total: 'الإجمالي',
    paidAmount: 'المبلغ المدفوع',
    amount: 'المبلغ',
    method: 'طريقة الدفع',
    referenceNumber: 'الرقم المرجعي',
    note: 'الملاحظة',
    reason: 'السبب',
    username: 'اسم المستخدم',
    password: 'كلمة المرور',
    companyName: 'اسم الشركة',
    items: 'الأصناف',
    ids: 'العناصر المحددة',
    email: 'البريد الإلكتروني',
    phone: 'رقم الهاتف',
    address: 'العنوان',
    date: 'التاريخ',
    from: 'تاريخ البداية',
    to: 'تاريخ النهاية',
    description: 'الوصف',
    type: 'النوع',
    planId: 'الخطة',
    days: 'عدد الأيام',
    direction: 'الاتجاه',
    accountId: 'الصندوق',
    fromAccountId: 'الصندوق اللي بيحوّل منه',
    toAccountId: 'الصندوق اللي بيحوّل له',
    openingBalance: 'الرصيد الافتتاحي',
    role: 'الصلاحية',
    code: 'الكود',
    title: 'العنوان',
    id: 'المعرّف',
};

const labelFor = (key) => FIELD_LABELS[key] || key;

/**
 * وصف مسار الخطأ بشكل مفهوم، مثال: items[1].price → "السطر 2: السعر"
 * @param {Array} path
 */
const describePath = (path) => {
    if (!Array.isArray(path) || path.length === 0) return '';

    // حالة الأصناف: items[1].price → السطر 2: السعر
    if (path[0] === 'items') {
        const index = path.find((p) => typeof p === 'number');
        const field = path[path.length - 1];
        if (typeof index === 'number') {
            const lineLabel = `السطر ${index + 1}`;
            if (typeof field === 'number') return lineLabel;
            return `${lineLabel}: ${labelFor(field)}`;
        }
        return labelFor('items');
    }

    return path
        .map((part) => (typeof part === 'number' ? `عنصر ${part + 1}` : labelFor(part)))
        .join(' - ');
};

/**
 * بناء رسالة عربية من تفصيلة خطأ Joi
 * @param {object} detail
 * @returns {string}
 */
const translateDetail = (detail) => {
    const type = String(detail.type || '');
    const ctx = detail.context || {};
    const pathLabel = describePath(detail.path);
    const fieldLabel = pathLabel || labelFor(ctx.key || '');
    const limit = ctx.limit;
    const valids = Array.isArray(ctx.valids) ? ctx.valids.join('، ') : '';

    const withField = (text) => (fieldLabel ? `${fieldLabel}: ${text}` : text);

    switch (type) {
        case 'any.required':
        case 'string.empty':
        case 'object.missing':
            return `${fieldLabel || 'البيانات'} مطلوب`;
        case 'string.base':
            return withField('يجب أن يكون نصاً');
        case 'string.min':
            return withField(`لا يمكن أن يقل عن ${limit} حرف`);
        case 'string.max':
            return withField(`لا يمكن أن يزيد عن ${limit} حرف، اختصر الاسم وحاول تاني`);
        case 'string.length':
            return withField(`يجب أن يكون ${limit} حرف بالظبط`);
        case 'string.email':
            return withField('صيغة البريد الإلكتروني غير صحيحة');
        case 'string.uri':
            return withField('الرابط غير صحيح، لازم يبدأ بـ http أو https');
        case 'string.pattern.base':
        case 'string.alphanum':
        case 'string.hex':
        case 'string.guid':
            return withField('الصيغة غير صحيحة');
        case 'number.base':
            return withField('يجب أن يكون رقماً');
        case 'number.empty':
            return `${fieldLabel || 'القيمة'} مطلوب`;
        case 'number.min':
            return withField(`لا يمكن أن يكون أقل من ${limit}`);
        case 'number.max':
            return withField(`لا يمكن أن يزيد عن ${limit}`);
        case 'number.greater':
            return withField(`يجب أن يكون أكبر من ${limit}`);
        case 'number.less':
            return withField(`يجب أن يكون أقل من ${limit}`);
        case 'number.integer':
            return withField('يجب أن يكون عدداً صحيحاً');
        case 'number.positive':
            return withField('يجب أن يكون رقماً موجباً');
        case 'number.unsafe':
            return withField('الرقم كبير جداً');
        case 'boolean.base':
            return withField('يجب أن تكون القيمة صحيح/خطأ');
        case 'date.base':
            return withField('التاريخ غير صحيح');
        case 'date.format':
        case 'date.strict':
            return withField('التاريخ غير صحيح، استخدم صيغة YYYY-MM-DD');
        case 'array.base':
            return withField('يجب أن تكون قائمة');
        case 'array.min':
            return `${fieldLabel || 'القائمة'}: يجب إضافة ${limit} عنصر على الأقل`;
        case 'array.max':
            return `${fieldLabel || 'القائمة'}: لا يمكن إضافة أكثر من ${limit} عنصر`;
        case 'array.includesRequiredUnknowns':
        case 'array.includesRequiredKnowns':
            return `${fieldLabel || 'القائمة'} فيها بيانات ناقصة، كمّل الحقول المطلوبة`;
        case 'array.unique':
            return `${fieldLabel || 'القائمة'} فيها عناصر مكررة`;
        case 'any.only':
            return withField(`يجب أن يكون أحد القيم: ${valids}`);
        case 'any.invalid':
            return withField('قيمة غير مسموح بها');
        case 'object.base':
            return withField('البيانات غير صحيحة');
        case 'object.unknown':
            return withField('حقل غير معروف');
        default:
            return withField('قيمة غير صالحة، راجع البيانات وحاول تاني');
    }
};

/**
 * تحويل كل أخطاء Joi إلى رسالة عربية واحدة
 * @param {Array} details
 * @returns {string}
 */
const formatJoiErrors = (details) => {
    if (!Array.isArray(details) || details.length === 0) return 'البيانات غير صحيحة';
    const messages = [];
    for (const detail of details) {
        const message = translateDetail(detail);
        if (message && !messages.includes(message)) messages.push(message);
    }
    return messages.join(' • ');
};

module.exports = { formatJoiErrors, describePath, translateDetail, FIELD_LABELS };
