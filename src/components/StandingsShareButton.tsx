import { useEffect, useRef, useState, type ReactNode } from "react";
import { drawTableCard } from "../lib/share";
import {
  LOCKED_COLUMN_KEYS,
  STANDINGS_SHARE_COLUMNS,
  SYSTEM_PRESETS,
  buildStandingsTableCardData,
  deletePersonalPreset,
  effectiveColumns,
  loadPersonalPresets,
  normalizeColumnKeys,
  savePersonalPreset,
  type ColumnKey,
  type StandingsShareInput,
  type StandingsSharePreset,
} from "../lib/standingsSharePresets";
import { ShareDialog } from "./ShareDialog";

export interface StandingsShareButtonProps {
  title: string;
  data: StandingsShareInput;
}

function browserStorage(): Storage | null {
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

function sameColumnKeys(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((key, index) => key === b[index]);
}

export function computeMenuLayout(
  rect: { top: number; bottom: number },
  viewportHeight: number,
): { up: boolean; maxHeight: number } {
  const GAP = 12;
  const below = Math.max(0, viewportHeight - rect.bottom - GAP);
  const above = Math.max(0, rect.top - GAP);
  const up = below < 220 && above > below;
  const maxHeight = Math.max(120, Math.min(420, up ? above : below));
  return { up, maxHeight };
}

export function StandingsShareButton({ title, data }: StandingsShareButtonProps) {
  const [selectedColumns, setSelectedColumns] = useState<ColumnKey[]>(() => [
    ...LOCKED_COLUMN_KEYS,
  ]);
  const [activePersonalId, setActivePersonalId] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuLayout, setMenuLayout] = useState<{ up: boolean; maxHeight: number } | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [presets, setPresets] = useState<StandingsSharePreset[]>(() =>
    loadPersonalPresets(browserStorage()),
  );
  const [feedback, setFeedback] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [redrawCounter, setRedrawCounter] = useState(0);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target;
      if (target instanceof Node && wrapRef.current?.contains(target)) return;
      setMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenuOpen(false);
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen]);

  const bumpRedraw = () => setRedrawCounter((n) => n + 1);

  const loadPreset = (preset: StandingsSharePreset, personal: boolean) => {
    setSelectedColumns([...preset.columns]);
    setActivePersonalId(personal ? preset.id : null);
    setNameDraft(personal ? preset.name : "");
    setFeedback(null);
    setConfirmDelete(false);
  };

  const selectMenuPreset = (preset: StandingsSharePreset, personal: boolean) => {
    setMenuOpen(false);
    loadPreset(preset, personal);
    setSettingsOpen(false);
    setDialogOpen(true);
    bumpRedraw();
  };

  const toggleMenu = () => {
    if (menuOpen) {
      setMenuOpen(false);
      return;
    }
    const rect = wrapRef.current?.getBoundingClientRect();
    if (rect) {
      setMenuLayout(computeMenuLayout(rect, window.innerHeight));
    } else {
      setMenuLayout(null);
    }
    setPresets(loadPersonalPresets(browserStorage()));
    setMenuOpen(true);
  };

  const selectCustom = () => {
    setMenuOpen(false);
    setSelectedColumns([...LOCKED_COLUMN_KEYS]);
    setActivePersonalId(null);
    setNameDraft("");
    setFeedback(null);
    setConfirmDelete(false);
    setSettingsOpen(true);
    setDialogOpen(true);
    bumpRedraw();
  };

  const selectPanelPreset = (preset: StandingsSharePreset, personal: boolean) => {
    loadPreset(preset, personal);
    bumpRedraw();
  };

  const toggleColumn = (key: ColumnKey, checked: boolean) => {
    const column = STANDINGS_SHARE_COLUMNS.find((c) => c.key === key);
    if (!column || column.locked) return;
    if (key === "next" && !data.showNext) return;
    const nextKeys = checked
      ? [...selectedColumns, key]
      : selectedColumns.filter((k) => k !== key);
    setSelectedColumns(normalizeColumnKeys(nextKeys));
    setFeedback(null);
    setConfirmDelete(false);
    bumpRedraw();
  };

  const clearOptionalColumns = () => {
    setSelectedColumns([...LOCKED_COLUMN_KEYS]);
    setFeedback(null);
    setConfirmDelete(false);
    bumpRedraw();
  };

  const commitNewPreset = (message: string) => {
    const result = savePersonalPreset(browserStorage(), {
      name: nameDraft,
      columns: selectedColumns,
    });
    if (!result.ok) {
      setFeedback(result.error);
      return;
    }
    setPresets(result.presets);
    setActivePersonalId(result.preset.id);
    setNameDraft(result.preset.name);
    setFeedback(message);
    setConfirmDelete(false);
    bumpRedraw();
  };

  const handleCreatePreset = () => commitNewPreset("已保存预设");

  const handleUpdatePreset = () => {
    if (!activePersonalId) return;
    const result = savePersonalPreset(browserStorage(), {
      id: activePersonalId,
      name: nameDraft,
      columns: selectedColumns,
    });
    if (!result.ok) {
      setFeedback(result.error);
      return;
    }
    setPresets(result.presets);
    setNameDraft(result.preset.name);
    setFeedback("已保存修改");
    setConfirmDelete(false);
    bumpRedraw();
  };

  const handleSaveAsNew = () => commitNewPreset("已另存为新预设");

  const handleStartNew = () => {
    setActivePersonalId(null);
    setNameDraft("");
    setSelectedColumns([...LOCKED_COLUMN_KEYS]);
    setFeedback(null);
    setConfirmDelete(false);
    bumpRedraw();
  };

  const handleConfirmDelete = () => {
    if (!activePersonalId) return;
    const result = deletePersonalPreset(browserStorage(), activePersonalId);
    if (!result.ok) {
      setFeedback(result.error);
      return;
    }
    setPresets(result.presets);
    setActivePersonalId(null);
    setNameDraft("");
    setFeedback("已删除预设");
    setConfirmDelete(false);
  };

  const editing = activePersonalId !== null;
  const editingName = activePersonalId
    ? (presets.find((p) => p.id === activePersonalId)?.name ?? "")
    : "";
  const currentEffectiveKeys = effectiveColumns(selectedColumns, data.showNext).map((c) => c.key);
  const isPresetActive = (preset: StandingsSharePreset) =>
    sameColumnKeys(
      effectiveColumns(preset.columns, data.showNext).map((c) => c.key),
      currentEffectiveKeys,
    );

  const renderPanelPreset = (preset: StandingsSharePreset, personal: boolean) => {
    const active = isPresetActive(preset);
    return (
      <button
        key={`${personal ? "personal" : "system"}-${preset.id}`}
        type="button"
        className={`share-columns-preset${active ? " active" : ""}`}
        aria-pressed={active}
        onClick={() => selectPanelPreset(preset, personal)}
      >
        {preset.name}
      </button>
    );
  };

  const controls: ReactNode = (
    <div className="share-columns">
      <button
        type="button"
        className="share-columns-toggle"
        aria-expanded={settingsOpen}
        onClick={() => setSettingsOpen((open) => !open)}
      >
        列设置
      </button>
      {settingsOpen && (
        <div className="share-columns-panel">
          <div className="share-columns-presets">
            {SYSTEM_PRESETS.map((preset) => renderPanelPreset(preset, false))}
            {presets.map((preset) => renderPanelPreset(preset, true))}
          </div>
          <div className="share-columns-list">
            {STANDINGS_SHARE_COLUMNS.map((column) => {
              const nextDisabled = column.key === "next" && !data.showNext;
              return (
                <label className="share-columns-item" key={column.key}>
                  <input
                    type="checkbox"
                    checked={selectedColumns.includes(column.key)}
                    disabled={column.locked || nextDisabled}
                    onChange={(event) => toggleColumn(column.key, event.target.checked)}
                  />
                  <span>{column.label}</span>
                </label>
              );
            })}
            {!data.showNext && (
              <span className="share-columns-note">阶段已结束，下轮暂不显示</span>
            )}
          </div>
          <div className="share-columns-actions">
            <button type="button" onClick={clearOptionalColumns}>
              清空可选列
            </button>
          </div>
          <div className="share-columns-save">
            <input
              className="input"
              type="text"
              aria-label="预设名称"
              maxLength={12}
              placeholder="预设名称"
              value={nameDraft}
              onChange={(event) => setNameDraft(event.target.value)}
            />
            {!editing && (
              <button type="button" onClick={handleCreatePreset}>
                保存预设
              </button>
            )}
            {editing && (
              <>
                <p className="share-columns-note share-columns-editing">
                  正在编辑：{editingName || nameDraft}
                </p>
                <button type="button" onClick={handleUpdatePreset}>
                  保存修改
                </button>
                <button type="button" onClick={handleSaveAsNew}>
                  另存为新预设
                </button>
                <button type="button" onClick={handleStartNew}>
                  新建预设
                </button>
                {!confirmDelete && (
                  <button type="button" onClick={() => setConfirmDelete(true)}>
                    删除预设
                  </button>
                )}
                {confirmDelete && (
                  <>
                    <button type="button" onClick={handleConfirmDelete}>
                      确认删除
                    </button>
                    <button type="button" onClick={() => setConfirmDelete(false)}>
                      取消
                    </button>
                  </>
                )}
              </>
            )}
          </div>
          <p className="share-columns-feedback" role="status">
            {feedback ?? ""}
          </p>
        </div>
      )}
    </div>
  );

  return (
    <div className="share-menu-wrap" ref={wrapRef}>
      <button
        type="button"
        className="share-btn"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        onClick={toggleMenu}
      >
        分享
      </button>
      {menuOpen && (
        <div
          className={`share-menu${menuLayout?.up ? " share-menu--up" : ""}`}
          role="menu"
          style={menuLayout ? { maxHeight: `${menuLayout.maxHeight}px` } : undefined}
        >
          {SYSTEM_PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              role="menuitem"
              onClick={() => selectMenuPreset(preset, false)}
            >
              {preset.name}
            </button>
          ))}
          {presets.length > 0 && (
            <>
              <div className="share-menu-sep" role="separator" />
              <div className="share-menu-title">我的预设</div>
              {presets.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  role="menuitem"
                  onClick={() => selectMenuPreset(preset, true)}
                >
                  {preset.name}
                </button>
              ))}
            </>
          )}
          <div className="share-menu-sep" role="separator" />
          <button type="button" role="menuitem" onClick={selectCustom}>
            自定义列…
          </button>
        </div>
      )}
      <ShareDialog
        open={dialogOpen}
        onClose={() => setDialogOpen(false)}
        title={title}
        url={data.url}
        draw={(canvas) => drawTableCard(canvas, buildStandingsTableCardData(data, selectedColumns))}
        controls={controls}
        redrawKey={String(redrawCounter)}
      />
    </div>
  );
}
