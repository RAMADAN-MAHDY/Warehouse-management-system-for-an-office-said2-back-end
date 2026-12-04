// أدوات بحث آمنة: تنضيف نص البحث ومنع حقن الـregex
const MAX_SEARCH_LENGTH = 100;

// يرجّع نص البحث بعد التنضيف، أو '' لو مش صالح
const cleanSearch = (value) => {
    if (typeof value !== 'string') return '';
    return value.normalize('NFKC').replace(/\s+/g, ' ').trim().slice(0, MAX_SEARCH_LENGTH);
};

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// شرط regex آمن (بحث جزئي من غير حساسية لحالة الأحرف)
const containsRegex = (value) => ({ $regex: escapeRegex(value), $options: 'i' });

module.exports = { cleanSearch, escapeRegex, containsRegex, MAX_SEARCH_LENGTH };
