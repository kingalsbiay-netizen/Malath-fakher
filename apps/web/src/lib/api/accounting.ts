declare global {
  interface Window {
    MALAZ_API_URL?: string;
  }
}

const API_URL = (typeof window !== 'undefined' ? window.MALAZ_API_URL : process.env.NEXT_PUBLIC_API_URL) || '';

async function fetchApi(endpoint: string, options: RequestInit = {}) {
  const response = await fetch(`${API_URL}/api/v1${endpoint}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...options.headers,
    },
  });
  if (!response.ok) throw new Error('API request failed');
  return response.json();
}

export const accountingApi = {
  getEntries: () => fetchApi('/accounting/entries'),
  createEntry: (data: any) => fetchApi('/accounting/entries', {
    method: 'POST',
    body: JSON.stringify(data)
  }),
  postEntry: (id: string) => fetchApi(`/accounting/entries/${id}/post`, { method: 'POST' }),
  getReports: (type: 'trial-balance' | 'income-statement' | 'balance-sheet') => fetchApi(`/accounting/reports/${type}`)
};
