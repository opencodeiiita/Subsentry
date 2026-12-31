import { Badge } from '@/components/ui/badge';
import { AnalyticsOverview } from '@/lib/api';
import { formatCurrency } from '@/lib/utils';

type CurrencyNoteProps = {
  analytics: Pick<
    AnalyticsOverview,
    'displayCurrency' | 'isEstimated' | 'rateTimestamp' | 'flaggedItems'
  >;
};

export default function CurrencyNote({ analytics }: CurrencyNoteProps) {
  const { displayCurrency, isEstimated, rateTimestamp, flaggedItems } = analytics;
  const unconverted = Array.isArray(flaggedItems) ? flaggedItems : [];
  const rateDate = new Date(rateTimestamp).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  });

  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-xs text-gray-400">
      {isEstimated ? (
        <>
          <Badge variant="warning">Estimated conversion</Badge>
          <span>
            Totals in {displayCurrency}, using rates from {rateDate}
          </span>
        </>
      ) : (
        <span>Totals in {displayCurrency}, no conversion applied</span>
      )}
      {unconverted.length > 0 && (
        <span className="text-amber-300">
          Not included, no exchange rate:{' '}
          {unconverted
            .map((sub) => `${sub.name} (${formatCurrency(sub.amount, sub.currency)})`)
            .join(', ')}
        </span>
      )}
    </div>
  );
}
