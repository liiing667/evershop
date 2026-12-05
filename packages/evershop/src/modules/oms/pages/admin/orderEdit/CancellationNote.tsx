import {
  Card,
  CardContent,
  CardHeader,
  CardTitle
} from '@components/common/ui/Card.js';
import { _ } from '@evershop/evershop/lib/locale/translate/_';
import React from 'react';

interface CancellationNoteProps {
  order: {
    status: { code: string } | null;
    cancellationReason: string | null;
  };
}

/**
 * Right-column card shown only on a canceled order. The reason is the
 * structured `order.cancellation_reason` column (not a parse of the activity
 * comment). On a partially-fulfilled order it sits next to the still-visible
 * Shipments/Items cards, making clear that only the unshipped remainder was
 * retired — and why.
 */
export default function CancellationNote({
  order: { status, cancellationReason }
}: CancellationNoteProps) {
  if (status?.code !== 'canceled') {
    return null;
  }
  return (
    <Card className="bg-popover border-destructive/40">
      <CardHeader>
        <CardTitle className="text-destructive">
          {_('Cancellation reason')}
        </CardTitle>
      </CardHeader>
      <CardContent>
        {cancellationReason ? (
          <div className="text-sm whitespace-pre-wrap break-words">
            {cancellationReason}
          </div>
        ) : (
          <span className="text-muted-foreground text-sm">
            {_('No reason recorded')}
          </span>
        )}
      </CardContent>
    </Card>
  );
}

export const layout = {
  areaId: 'rightSide',
  sortOrder: 15
};

export const query = `
  query Query {
    order(uuid: getContextValue("orderId")) {
      status {
        code
      }
      cancellationReason
    }
  }
`;
