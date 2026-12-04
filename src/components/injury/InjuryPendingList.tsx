import type { InjuryEventCandidateDTO } from "../../../shared/types";
import { COPY } from "./injuryCopy";
import { eventLine, initials } from "./injuryModel";

export interface InjuryPendingListProps {
  events: InjuryEventCandidateDTO[];
  onCreate: (event: InjuryEventCandidateDTO) => void;
}

export function InjuryPendingList({ events, onCreate }: InjuryPendingListProps) {
  if (events.length === 0) {
    return (
      <div className="injury-empty injury-empty-pending">
        <strong>{COPY.pendingEmptyTitle}</strong>
        <p>{COPY.pendingEmptyBody}</p>
      </div>
    );
  }
  return (
    <div className="injury-pending-list">
      {events.map((event) => (
        <div className="injury-pending-item" key={event.eventId}>
          <span className="injury-avatar" aria-hidden="true">
            {initials(event.playerName ?? "—")}
          </span>
          <span className="injury-pending-main">
            <strong title={event.playerName ?? undefined}>{event.playerName ?? "—"}</strong>
            <span className="injury-sub">{event.teamName}</span>
            <span className="injury-event-line">{eventLine(event)}</span>
          </span>
          <button type="button" className="injury-row-action" onClick={() => onCreate(event)}>
            {COPY.pendingCreate}
          </button>
        </div>
      ))}
    </div>
  );
}
