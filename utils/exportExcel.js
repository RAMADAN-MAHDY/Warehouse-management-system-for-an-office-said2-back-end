const path = require('path');
const fs = require('fs');

// تحميل مكتبة xlsx عند أول استخدام فقط:
// كانت بتتحمل مع كل cold start (7 ميجا) وهي مستخدمة في التصدير بس
let XLSX = null;
const getXLSX = () => {
  if (!XLSX) XLSX = require('xlsx');
  return XLSX;
};

module.exports = function exportExcel(data, sheetName) {
  const lib = getXLSX();
  const worksheet = lib.utils.json_to_sheet(data);
  const workbook = lib.utils.book_new();
  lib.utils.book_append_sheet(workbook, worksheet, sheetName);
  const buffer = lib.write(workbook, { type: 'buffer', bookType: 'xlsx' });
  return buffer;
};
