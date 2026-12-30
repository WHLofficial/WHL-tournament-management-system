import { useId } from "react";
import type { InjuryEventCandidateDTO } from "../../../shared/types";
import { Modal } from "../Modal";
import { COPY } from "./injuryCopy";
import { eventLine, initials } from "./injuryModel";

export interface InjuryEventPickerProps {
  events: InjuryEventCandidateDTO[];
  onSelect: (event: InjuryEventCandidateDTO) => void;
  onClose: () => void;
}

export function InjuryEventPicker({ events, onSelect, onClose }: InjuryEventPickerProps) {
  const titleId = useId();

  return (
    <Modal
      labelledBy={titleId}
      layerClassName="injury-modal-wrap"
      layerIsBackdrop
      dialogClassName="injury-modal injury-picker"
      closeOnEsc
      closeOnBackdrop
      onRequestClose={onClose}
    >
        <h3 id={titleId}>{COPY.selectEvent}</h3>
        {events.length === 0 ? (
          <p className="injury-empty-line">{COPY.noPendingEvents}</p>
        ) : (
          <div className="injury-picker-list">
            {events.map((event) => (
              <button
                type="button"
                className="injury-picker-item"
                key={event.eventId}
                onClick={() => onSelect(event)}
              >
                <span className="injury-avatar" aria-hidden="true">
                  {initials(event.playerName ?? "—")}
                </span>
                <span className="injury-pending-main">
                  <strong>{event.playerName ?? "—"}</strong>
                  <span className="injury-sub">{event.teamName}</span>
                  <span className="injury-event-line">{eventLine(event)}</span>
                </span>
                <span className="injury-picker-arrow" aria-hidden="true">
                  →
                </span>
              </button>
            ))}
          </div>
        )}
        <div className="injury-modal-actions">
          <button type="button" className="injury-btn injury-btn-ghost" onClick={onClose}>
            {COPY.drawer.cancel}
          </button>
        </div>
    </Modal>
  );
}
