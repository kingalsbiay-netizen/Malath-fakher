'use client';
import { useState } from 'react';
import { accountingApi } from '@/lib/api/accounting';

export default function CreateEntryForm() {
  const [loading, setLoading] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    // Add form logic and data mapping here
    alert('سيتم إرسال القيد');
    setLoading(false);
  };

  return (
    <form onSubmit={handleSubmit} className="p-6 bg-white shadow rounded-lg max-w-2xl">
      <h2 className="text-xl font-bold mb-4">تسجيل قيد محاسبي جديد</h2>
      <div className="grid gap-4">
        <input type="text" placeholder="الوصف" className="border p-2 rounded" required />
        <input type="date" className="border p-2 rounded" required />
        {/* Lines input logic can be added here */}
        <button type="submit" disabled={loading} className="bg-teal-700 text-white p-2 rounded">
          {loading ? 'جاري الحفظ...' : 'حفظ القيد'}
        </button>
      </div>
    </form>
  );
}
