import React from 'react';

export default function AccountingPage() {
  return (
    <div className="p-6">
      <h1 className="text-2xl font-bold mb-6">الوحدة المحاسبية</h1>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        <a href="/accounting/journal-entries" className="p-6 border rounded-lg hover:shadow-md transition">
          <h2 className="text-lg font-semibold">إدارة القيود اليومية</h2>
          <p className="text-gray-600">تسجيل وعرض القيود المحاسبية</p>
        </a>
        <a href="/accounting/reports" className="p-6 border rounded-lg hover:shadow-md transition">
          <h2 className="text-lg font-semibold">التقارير المالية</h2>
          <p className="text-gray-600">ميزان المراجعة، قائمة الدخل، المركز المالي</p>
        </a>
      </div>
    </div>
  );
}
