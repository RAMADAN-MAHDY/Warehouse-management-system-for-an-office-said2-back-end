const { round2 } = require('./money');

/**
 * حالة الدفع محسوبة على مستوى الفاتورة (بعد خصم المرتجعات) وبالقرش.
 * @param {number} totalAmount إجمالي الفاتورة بعد خصم المرتجع
 * @param {number} paidAmount المبلغ المدفوع
 * @returns {'paid'|'partial'|'unpaid'}
 */
const computePaymentStatus = (totalAmount, paidAmount) => {
  const total = round2(totalAmount);
  const paid = round2(paidAmount || 0);

  // هامش صغير جداً (نصف قرش) عشان فروق التقريب ما تتحولش لحالة "جزئية" غلط
  if (paid + 0.005 >= total) {
    return 'paid';
  } else if (paid > 0) {
    return 'partial';
  } else {
    return 'unpaid';
  }
};

module.exports = { computePaymentStatus };
