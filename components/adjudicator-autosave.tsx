"use client";

import { useEffect, useRef, useState } from "react";

import { autosaveAdjudicatorScorecard } from "@/app/portal/adjudication/[id]/actions";

type SaveState = "idle" | "pending" | "saving" | "saved" | "offline" | "error";

type OfflineScorecardDraft = {
  applicationId: string;
  baseUpdatedAt: string;
  savedAt: string;
  scorecardId: string;
  values: Record<string, string>;
};

export function offlineScorecardDraftKey(
  applicationId: string,
  scorecardId: string,
) {
  return `ghsmta:offline-scorecard-draft:${applicationId}:${scorecardId}`;
}

function legacyOfflineScorecardDraftKey(applicationId: string) {
  return `ghsmta:offline-scorecard-draft:${applicationId}`;
}

export const SCORECARD_SAVE_REQUEST_EVENT =
  "ghsmta:scorecard-save-request";

function broadcastOfflineDraftChange(applicationId: string, hasDraft: boolean) {
  window.dispatchEvent(
    new CustomEvent("ghsmta:offline-scorecard-draft-changed", {
      detail: { applicationId, hasDraft },
    }),
  );
}

function namedControls(form: HTMLFormElement) {
  return Array.from(form.elements).filter(
    (element): element is HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement =>
      element instanceof HTMLInputElement ||
      element instanceof HTMLSelectElement ||
      element instanceof HTMLTextAreaElement,
  ).filter((element) => Boolean(element.name) && element.type !== "file");
}

function changedFieldName(target: EventTarget | null) {
  if (
    target instanceof HTMLInputElement ||
    target instanceof HTMLSelectElement ||
    target instanceof HTMLTextAreaElement
  ) {
    return target.name;
  }

  if (!(target instanceof Element)) return "";

  const richTextField = target.closest<HTMLElement>(
    "[data-scorecard-field-name]",
  );
  return richTextField?.dataset.scorecardFieldName ?? "";
}

function formValues(form: HTMLFormElement, fieldNames: Set<string>) {
  const values: Record<string, string> = {};

  for (const element of namedControls(form)) {
    if (!fieldNames.has(element.name)) continue;

    if (element instanceof HTMLInputElement && ["checkbox", "radio"].includes(element.type)) {
      values[element.name] = element.checked ? element.value || "on" : "";
      continue;
    }

    values[element.name] = element.value;
  }

  return values;
}

function writeOfflineDraft({
  applicationId,
  baseUpdatedAt,
  dirtyFields,
  form,
  scorecardId,
}: {
  applicationId: string;
  baseUpdatedAt: string;
  dirtyFields: Set<string>;
  form: HTMLFormElement;
  scorecardId: string;
}) {
  if (dirtyFields.size === 0) return null;

  const draft: OfflineScorecardDraft = {
    applicationId,
    baseUpdatedAt,
    savedAt: new Date().toISOString(),
    scorecardId,
    values: formValues(form, dirtyFields),
  };
  window.localStorage.setItem(
    offlineScorecardDraftKey(applicationId, scorecardId),
    JSON.stringify(draft),
  );
  broadcastOfflineDraftChange(applicationId, true);
  return draft;
}

function readOfflineDraft(applicationId: string, scorecardId: string) {
  try {
    const raw = window.localStorage.getItem(
      offlineScorecardDraftKey(applicationId, scorecardId),
    );
    if (!raw) return null;
    const draft = JSON.parse(raw) as OfflineScorecardDraft;
    return draft.applicationId === applicationId && draft.scorecardId === scorecardId
      ? draft
      : null;
  } catch {
    return null;
  }
}

function clearOfflineDraft(applicationId: string, scorecardId: string) {
  window.localStorage.removeItem(offlineScorecardDraftKey(applicationId, scorecardId));
  window.localStorage.removeItem(legacyOfflineScorecardDraftKey(applicationId));
  broadcastOfflineDraftChange(applicationId, false);
}

function restoreOfflineDraft(form: HTMLFormElement, draft: OfflineScorecardDraft) {
  for (const element of namedControls(form)) {
    if (!(element.name in draft.values)) continue;
    const value = draft.values[element.name] ?? "";

    if (element instanceof HTMLInputElement && ["checkbox", "radio"].includes(element.type)) {
      element.checked = value !== "";
    } else {
      element.value = value;
    }

    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  }

  window.dispatchEvent(
    new CustomEvent("ghsmta:offline-draft-restore", {
      detail: { applicationId: draft.applicationId, values: draft.values },
    }),
  );
}

export function AdjudicatorAutosave({
  applicationId,
  disabled = false,
  scorecardId,
  serverUpdatedAt,
}: {
  applicationId: string;
  disabled?: boolean;
  scorecardId: string;
  serverUpdatedAt: string;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inFlightRef = useRef(false);
  const queuedRef = useRef(false);
  const restoredRef = useRef(false);
  const dirtyFieldsRef = useRef(new Set<string>());
  const dirtyVersionsRef = useRef(new Map<string, number>());
  const changeSequenceRef = useRef(0);
  const serverUpdatedAtRef = useRef(serverUpdatedAt);
  const [state, setState] = useState<SaveState>(disabled ? "idle" : "saved");
  const [message, setMessage] = useState(
    disabled
      ? "Submitted scorecards are read-only."
      : "Scores and comments autosave as you work.",
  );

  useEffect(() => {
    if (disabled) return;

    const form = hostRef.current?.closest("form");
    if (!form) return;

    let disposed = false;

    const markDirty = (fieldName: string) => {
      if (!fieldName) return;
      changeSequenceRef.current += 1;
      dirtyFieldsRef.current.add(fieldName);
      dirtyVersionsRef.current.set(fieldName, changeSequenceRef.current);
    };

    const saveDraftOnDevice = () =>
      writeOfflineDraft({
        applicationId,
        baseUpdatedAt: serverUpdatedAtRef.current,
        dirtyFields: dirtyFieldsRef.current,
        form,
        scorecardId,
      });

    const runSave = async () => {
      if (disposed) return;

      const changedFields = [...dirtyFieldsRef.current];
      if (changedFields.length === 0) return;

      if (inFlightRef.current) {
        queuedRef.current = true;
        return;
      }

      inFlightRef.current = true;
      queuedRef.current = false;
      setState("saving");
      setMessage("Autosaving scores and comments…");

      if (!navigator.onLine) {
        saveDraftOnDevice();
        inFlightRef.current = false;
        setState("offline");
        setMessage("Offline — scores and comments saved on this device.");
        return;
      }

      let result: Awaited<ReturnType<typeof autosaveAdjudicatorScorecard>>;
      try {
        const savePayload = new FormData(form);
        savePayload.set("_scorecard_changed_fields", JSON.stringify(changedFields));
        savePayload.set("_scorecard_base_updated_at", serverUpdatedAtRef.current);
        const savedFieldVersions = new Map(
          changedFields.map((fieldName) => [
            fieldName,
            dirtyVersionsRef.current.get(fieldName),
          ]),
        );
        result = await autosaveAdjudicatorScorecard(
          applicationId,
          savePayload,
        );

        if (result.ok) {
          for (const fieldName of changedFields) {
            if (
              dirtyVersionsRef.current.get(fieldName) ===
              savedFieldVersions.get(fieldName)
            ) {
              dirtyFieldsRef.current.delete(fieldName);
              dirtyVersionsRef.current.delete(fieldName);
            }
          }
        }
      } catch (error) {
        saveDraftOnDevice();
        inFlightRef.current = false;
        setState(navigator.onLine ? "error" : "offline");
        setMessage(
          navigator.onLine
            ? error instanceof Error
              ? `Server sync failed — scorecard changes are saved on this device. ${error.message}`
              : "Server sync failed — scorecard changes are saved on this device."
            : "Offline — scores and comments saved on this device.",
        );
        return;
      }

      inFlightRef.current = false;
      if (disposed) return;

      if (result.ok) {
        serverUpdatedAtRef.current = result.savedAt;
        clearOfflineDraft(applicationId, scorecardId);
        if (dirtyFieldsRef.current.size > 0) {
          saveDraftOnDevice();
        }
        setState("saved");
        setMessage(
          `Autosaved ${new Date(result.savedAt).toLocaleTimeString([], {
            hour: "numeric",
            minute: "2-digit",
            second: "2-digit",
          })}`,
        );
      } else {
        saveDraftOnDevice();
        setState("error");
        setMessage(result.error ? `Scorecard saved on this device. ${result.error}` : "Scorecard saved on this device. Autosave failed.");
      }

      if (queuedRef.current) {
        void runSave();
      }
    };

    const scheduleSave = (event: Event) => {
      markDirty(changedFieldName(event.target));
      if (timerRef.current) clearTimeout(timerRef.current);
      // Rich-text fields mirror their content into a hidden form control.
      // Let React commit that controlled value before taking the device copy.
      window.setTimeout(() => {
        if (!disposed) saveDraftOnDevice();
      }, 0);
      setState(navigator.onLine ? "pending" : "offline");
      setMessage(
        navigator.onLine
          ? "Changes captured — autosave pending."
          : "Offline — scores and comments saved on this device.",
      );
      timerRef.current = setTimeout(() => void runSave(), 900);
    };

    const syncStoredDraft = () => {
      if (timerRef.current) clearTimeout(timerRef.current);
      const draft = readOfflineDraft(applicationId, scorecardId);
      if (!draft) return;
      setState(navigator.onLine ? "saving" : "offline");
      setMessage(
        navigator.onLine
          ? "Back online — syncing saved scorecard…"
          : "Offline — scores and comments saved on this device.",
      );
      if (navigator.onLine) {
        timerRef.current = setTimeout(() => void runSave(), 250);
      }
    };

    const markOffline = () => {
      saveDraftOnDevice();
      setState("offline");
      setMessage("Offline — scores and comments saved on this device.");
    };

    const saveNow = (event: Event) => {
      const requestedApplicationId = (
        event as CustomEvent<{ applicationId?: string }>
      ).detail?.applicationId;

      if (requestedApplicationId !== applicationId) return;
      if (timerRef.current) clearTimeout(timerRef.current);
      void runSave();
    };

    if (!restoredRef.current) {
      const draft = readOfflineDraft(applicationId, scorecardId);
      if (draft) {
        restoredRef.current = true;
        const serverIsNewer =
          new Date(serverUpdatedAtRef.current).getTime() >
          new Date(draft.baseUpdatedAt).getTime();

        if (serverIsNewer) {
          clearOfflineDraft(applicationId, scorecardId);
          setState("saved");
          setMessage(
            "A stale device draft was discarded; the newer server scorecard was kept.",
          );
        } else {
          for (const fieldName of Object.keys(draft.values)) {
            markDirty(fieldName);
          }
          restoreOfflineDraft(form, draft);
          window.setTimeout(() => {
            if (disposed) return;
            setState(navigator.onLine ? "pending" : "offline");
            setMessage(
              navigator.onLine
                ? "Restored unsynced scorecard — syncing now…"
                : "Restored offline scores and comments.",
            );
          }, 0);
          timerRef.current = setTimeout(
            () => void runSave(),
            navigator.onLine ? 350 : 900,
          );
        }
      }
    }

    form.addEventListener("input", scheduleSave);
    form.addEventListener("change", scheduleSave);
    window.addEventListener("online", syncStoredDraft);
    window.addEventListener("offline", markOffline);
    window.addEventListener(SCORECARD_SAVE_REQUEST_EVENT, saveNow);

    return () => {
      disposed = true;
      if (timerRef.current) clearTimeout(timerRef.current);
      form.removeEventListener("input", scheduleSave);
      form.removeEventListener("change", scheduleSave);
      window.removeEventListener("online", syncStoredDraft);
      window.removeEventListener("offline", markOffline);
      window.removeEventListener(SCORECARD_SAVE_REQUEST_EVENT, saveNow);
    };
  }, [applicationId, disabled, scorecardId]);

  return (
    <div
      className={`autosave-status autosave-status-${state}`}
      ref={hostRef}
      role="status"
      aria-live="polite"
    >
      <span aria-hidden="true" />
      {message}
    </div>
  );
}
