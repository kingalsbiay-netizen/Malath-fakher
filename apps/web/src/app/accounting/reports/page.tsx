'use client';
import { useState, useEffect } from 'react';
import { accountingApi } from '@/lib/api/accounting';

export default function AccountingReportsPage() {
  const [reportType, setReportType] = useState<'trial-balance' | 'income-statement' | 'balance-sheet'>('trial-balance');
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(false);

  const fetchReport = async () => {
    setLoading(true);
    try {
      const res = await accountingApi.getReports(reportType);
      setData(res);
    } catch (err) {
      console.error(err);
      alert('فشل جلب التقرير');
    }
    setLoading(false);
  };

  useEffect(() => {
    fetchReport();
  }, [reportType]);

  return (
    <div className="p-6">
      <h1 className="text-2xl font-bold mb-6">التقارير المحاسبية</h1>

      <div className="flex gap-4 mb-8">
        <button
          onClick={() => setReportType('trial-balance')}
          className={`px-4 py-2 rounded ${reportType === 'trial-balance' ? 'bg-teal-700 text-white' : 'bg-gray-200'}`}
        >
          ميزان المراجعة
        </button>
        <button
          onClick={() => setReportType('income-statement')}
          className={`px-4 py-2 rounded ${reportType === 'income-statement' ? 'bg-teal-700 text-white' : 'bg-gray-200'}`}
        >
          قائمة الدخل
        </button>
        <button
          onClick={() => setReportType('balance-sheet')}
          className={`px-4 py-2 rounded ${reportType === 'balance-sheet' ? 'bg-teal-700 text-white' : 'bg-gray-200'}`}
        >
          المركز المالي (الميزانية)
        </button>
      </div>

      {loading ? (
        <p>جاري التحميل...</p>
      ) : (
        <div className="bg-white p-6 shadow rounded-lg overflow-auto">
          <pre className="text-sm">{JSON.stringify(data, null, 2)}</pre>
          {/* سيتم تحويل هذا الـ JSON إلى جداول منسقة في الخطوة القادمة */}
        </div>
      )}
    </div>
  );
}
