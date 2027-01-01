'use client';

import { useState } from 'react';
import { useAuth } from '@clerk/nextjs';
import { Download, FileJson, FileSpreadsheet, Loader2 } from 'lucide-react';
import { API_BASE_URL } from '@/lib/api';

type ExportFormat = 'csv' | 'json';

export default function ExportButtons() {
  const { getToken } = useAuth();
  const [downloading, setDownloading] = useState<ExportFormat | null>(null);
  const [error, setError] = useState<string | null>(null);

  const download = async (format: ExportFormat) => {
    setDownloading(format);
    setError(null);
    try {
      const token = await getToken();
      const response = await fetch(
        `${API_BASE_URL}/api/subscriptions/export?format=${format}`,
        { headers: token ? { Authorization: `Bearer ${token}` } : {} }
      );
      if (!response.ok) throw new Error('Export failed');
      const blob = await response.blob();
      const disposition = response.headers.get('Content-Disposition') || '';
      const filename =
        disposition.match(/filename="?([^";]+)"?/)?.[1] ||
        `subscriptions-export.${format}`;
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch {
      setError('Could not export your subscriptions. Please try again.');
    } finally {
      setDownloading(null);
    }
  };

  const buttonClass =
    'inline-flex items-center gap-2 rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm font-medium text-gray-700 transition hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-60 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-200 dark:hover:bg-gray-800';

  return (
    <div className="flex flex-col items-start gap-2">
      <div className="flex flex-wrap gap-2" aria-label="Export subscriptions">
        <button type="button" className={buttonClass} disabled={downloading !== null} onClick={() => download('csv')}>
          {downloading === 'csv' ? <Loader2 className="h-4 w-4 animate-spin" /> : <FileSpreadsheet className="h-4 w-4" />}
          Export CSV
        </button>
        <button type="button" className={buttonClass} disabled={downloading !== null} onClick={() => download('json')}>
          {downloading === 'json' ? <Loader2 className="h-4 w-4 animate-spin" /> : <FileJson className="h-4 w-4" />}
          Export JSON
        </button>
        <span className="sr-only"><Download className="h-4 w-4" /> Download subscription export</span>
      </div>
      {error ? <p role="alert" className="text-sm text-red-600">{error}</p> : null}
    </div>
  );
}
