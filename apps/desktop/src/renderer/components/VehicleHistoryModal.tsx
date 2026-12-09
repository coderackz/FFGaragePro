import { useNavigate } from "react-router";
import { DOC_LABELS } from "@ffgp/shared";
import { formatAED, formatDate } from "../lib/format";
import type { DocumentSummary, Vehicle } from "../lib/types";
import { useApi } from "../lib/useApi";
import { Empty, Modal, Spinner, StatusBadge, Table } from "./ui";

/** Every estimate, job card and invoice made for a car, whoever owned it at the time. */
export function VehicleHistoryModal({ vehicle, onClose }: { vehicle: Vehicle | null; onClose: () => void }) {
  const navigate = useNavigate();
  const { data, loading } = useApi<{ documents: DocumentSummary[] }>(vehicle ? `/api/documents?vehicleId=${vehicle.id}&cancelled=show` : null);
  return (
    <Modal open={vehicle !== null} onClose={onClose} title={vehicle ? `History of ${vehicle.plate}` : "History"} width="max-w-3xl">
      {loading && !data ? <Spinner /> : (
        <div className="-mx-5 -my-4">
          <Table
            rows={data?.documents ?? []}
            rowKey={(d) => d.id}
            onRowClick={(d) => { onClose(); navigate(`/documents/${d.id}`); }}
            empty={<Empty title="Nothing has been done on this vehicle yet" />}
            columns={[
              { header: "Number", cell: (d) => <span className="font-mono font-medium">{d.number}</span> },
              { header: "Type", cell: (d) => DOC_LABELS[d.type] },
              { header: "Date", cell: (d) => formatDate(d.createdAt) },
              { header: "Customer", cell: (d) => d.customerName },
              { header: "Status", cell: (d) => <StatusBadge status={d.status} cancelled={!!d.cancelled} /> },
              { header: "Total", cell: (d) => formatAED(d.grossFils), align: "right" },
            ]}
          />
        </div>
      )}
    </Modal>
  );
}
