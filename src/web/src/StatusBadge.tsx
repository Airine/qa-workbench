import {Badge} from '@/components/ui/badge';
import {statusLabel} from '@/lib/api';

export default function StatusBadge({status}: {status: string}) {
  return <Badge variant="outline" className="qa-status" data-status={status}><i aria-hidden="true"/>{statusLabel(status)}</Badge>;
}
