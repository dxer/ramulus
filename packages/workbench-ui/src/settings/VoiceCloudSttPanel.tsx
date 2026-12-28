import {
  CLOUD_STT_PRESETS,
  type CloudSttPresetDef,
  type CloudSttPresetId,
  type CloudSttTestRequest,
  type CloudSttTestResult,
  getCloudSttPreset,
  type LocalVoiceStatus,
  type VoiceConfigUpdate,
} from "@ramulus/core";
import {
  type MutableRefObject,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { useT } from "../i18n.tsx";
import { Icon, ProviderLogo } from "../icons.tsx";
import { openExternalUrl } from "../platform-io.ts";
import { useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import type { MenuItem } from "../ui/overlays.tsx";
import { Row } from "./controls.tsx";

const PRESET_NAME_KEYS: Record<CloudSttPresetId, string> = {
  siliconflow: "voice.cloud.preset.siliconflow",
  dashscope: "voice.cloud.preset.dashscope",
  volcengine: "voice.cloud.preset.volcengine",
  groq: "voice.cloud.preset.groq",
  openai: "voice.cloud.preset.openai",
  custom_openai: "voice.cloud.preset.custom_openai",
};

const PRESET_API_KEY_URLS: Partial<Record<CloudSttPresetId, string>> = {
  siliconflow: "https://cloud.siliconflow.cn/account/ak",
  dashscope: "https://bailian.console.aliyun.com/?apiKey=1",
  volcengine: "https://console.volcengine.com/speech/app",
  groq: "https://console.groq.com/keys",
  openai: "https://platform.openai.com/api-keys",
};

const MODEL_NOTE_KEYS: Record<string, string> = {
  "FunAudioLLM/SenseVoiceSmall": "voice.cloud.model.senseVoice",
  "TeleAI/TeleSpeechASR": "voice.cloud.model.teleSpeech",
  "qwen3-asr-flash": "voice.cloud.model.qwenFlash",
  "seed-asr-realtime-2.5-261225": "voice.cloud.model.seedRealtime25",
  "seed-asr-realtime-2.0": "voice.cloud.model.seedRealtime20",
  "whisper-large-v3-turbo": "voice.cloud.model.whisperTurbo",
  "whisper-large-v3": "voice.cloud.model.whisperLarge",
  "gpt-transcribe": "voice.cloud.model.gptTranscribe",
  "gpt-4o-mini-transcribe": "voice.cloud.model.gptMiniTranscribe",
  "whisper-1": "voice.cloud.model.whisperClassic",
};

const keyPlaceholderKeys: Record<CloudSttPresetId, string> = {
  siliconflow: "voice.cloud.keyPlaceholder.siliconflow",
  dashscope: "voice.cloud.keyPlaceholder.dashscope",
  volcengine: "voice.cloud.keyPlaceholder.volcengine",
  groq: "voice.cloud.keyPlaceholder.groq",
  openai: "voice.cloud.keyPlaceholder.openai",
  custom_openai: "voice.cloud.keyPlaceholder.custom_openai",
};

export interface CloudSttDraftSnapshot extends CloudSttTestRequest {
  hasSavedKey: boolean;
}

export interface VoiceCloudSttPanelProps {
  status: LocalVoiceStatus;
  onPatch: (patch: VoiceConfigUpdate, key: string) => Promise<boolean>;
  onTestConnection: () => void;
  cloudTesting: boolean;
  cloudTestDiag: CloudSttTestResult | null;
  onClearTestDiag: () => void;
  onDraftKeyChange?: (available: boolean) => void;
  disabled?: boolean;
  apiKeyInputRef?: RefObject<HTMLInputElement | null>;
  baseUrlInputRef?: RefObject<HTMLInputElement | null>;
  draftRef: MutableRefObject<CloudSttDraftSnapshot | null>;
  languageRow?: ReactNode;
  vocabularyRow?: ReactNode;
}

function messageKey(key: string) {
  return key as Parameters<ReturnType<typeof useT>>[0];
}

function presetName(t: ReturnType<typeof useT>, preset: CloudSttPresetDef) {
  return t(messageKey(PRESET_NAME_KEYS[preset.id]));
}

function modelNote(t: ReturnType<typeof useT>, model: string) {
  const key = MODEL_NOTE_KEYS[model];
  return key ? t(messageKey(key)) : null;
}

function ProviderMark({
  presetId,
  configured = false,
  size = "sm",
}: {
  presetId: CloudSttPresetId;
  configured?: boolean;
  size?: "sm" | "lg";
}) {
  return (
    <span className={`voice-prov-mark is-${size}`} aria-hidden="true">
      {presetId === "custom_openai" ? (
        <Icon name="sliders" cls={size === "lg" ? "sm" : "xs"} />
      ) : (
        <ProviderLogo provider={presetId} />
      )}
      {configured ? <span className="voice-prov-mark-dot" /> : null}
    </span>
  );
}

export function VoiceCloudSttPanel({
  status,
  onPatch,
  onTestConnection,
  cloudTesting,
  cloudTestDiag,
  onClearTestDiag,
  onDraftKeyChange,
  disabled = false,
  apiKeyInputRef,
  baseUrlInputRef,
  draftRef,
  languageRow,
  vocabularyRow,
}: VoiceCloudSttPanelProps) {
  const api = useShell();
  const t = useT();
  const keyInputId = useId();
  const modelInputId = useId();
  const baseUrlInputId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const localKeyInputRef = useRef<HTMLInputElement | null>(null);
  const modelInputRef = useRef<HTMLInputElement | null>(null);
  const focusTargetRef = useRef<"key" | "model" | null>(null);

  const [configOpen, setConfigOpen] = useState(false);
  const [detailPresetId, setDetailPresetId] = useState<CloudSttPresetId>(status.config.cloudStt.preset);
  const [showApiKey, setShowApiKey] = useState(false);
  const [editingKey, setEditingKey] = useState(false);
  const [draftApiKey, setDraftApiKey] = useState("");

  const cloudConfig = status.config.cloudStt;
  const activePreset = getCloudSttPreset(cloudConfig.preset);
  const detailPreset = getCloudSttPreset(configOpen ? detailPresetId : cloudConfig.preset);
  const previousDetailPresetRef = useRef(detailPreset.id);
  const draftPresetRef = useRef(detailPreset.id);

  const activeStoredPreset = cloudConfig.presets?.[activePreset.id];
  const detailStoredPreset = cloudConfig.presets?.[detailPreset.id];
  const cloudStatus = status.cloudStt;

  const activeHasSavedKey = Boolean(cloudStatus?.configuredPresets.includes(activePreset.id));
  const activeSavedKeyHint = cloudStatus?.effectivePreset === activePreset.id ? cloudStatus.apiKeyHint : null;
  const activeEffectiveBaseUrl = activeStoredPreset?.baseUrl?.trim() || activePreset.defaultBaseUrl;
  const activeEffectiveModel = activeStoredPreset?.model?.trim() || activePreset.defaultModel;
  const activeNeedsConfig = !activeHasSavedKey || !activeEffectiveBaseUrl || !activeEffectiveModel;
  const activeDisplayName = presetName(t, activePreset);

  const detailHasSavedKey = Boolean(cloudStatus?.configuredPresets.includes(detailPreset.id));
  const detailSavedKeyHint = cloudStatus?.effectivePreset === detailPreset.id ? cloudStatus.apiKeyHint : null;
  const detailDisplayName = presetName(t, detailPreset);
  const detailKeyUrl = PRESET_API_KEY_URLS[detailPreset.id];

  const [draftModel, setDraftModel] = useState(detailStoredPreset?.model ?? detailPreset.defaultModel);
  const [draftBaseUrl, setDraftBaseUrl] = useState(detailStoredPreset?.baseUrl ?? detailPreset.defaultBaseUrl);

  const assignKeyInputRef = useCallback(
    (node: HTMLInputElement | null) => {
      localKeyInputRef.current = node;
      if (apiKeyInputRef) {
        (apiKeyInputRef as MutableRefObject<HTMLInputElement | null>).current = node;
      }
    },
    [apiKeyInputRef],
  );

  const clearDraftKey = useCallback(
    (targetPreset?: CloudSttPresetId) => {
      if (targetPreset && draftPresetRef.current !== targetPreset) return;
      setDraftApiKey("");
      onDraftKeyChange?.(false);
      if (draftRef.current) {
        const next = { ...draftRef.current };
        delete next.apiKey;
        draftRef.current = next;
      }
    },
    [draftRef, onDraftKeyChange],
  );

  useEffect(() => {
    if (!configOpen) {
      setDetailPresetId(activePreset.id);
    }
  }, [activePreset.id, configOpen]);

  useEffect(() => {
    setDraftModel(detailStoredPreset?.model ?? detailPreset.defaultModel);
    setDraftBaseUrl(detailStoredPreset?.baseUrl ?? detailPreset.defaultBaseUrl);
    if (previousDetailPresetRef.current !== detailPreset.id) {
      clearDraftKey(previousDetailPresetRef.current);
      setShowApiKey(false);
      setEditingKey(false);
      previousDetailPresetRef.current = detailPreset.id;
      draftPresetRef.current = detailPreset.id;
    }
    onClearTestDiag();
  }, [
    detailPreset.id,
    detailPreset.defaultBaseUrl,
    detailPreset.defaultModel,
    detailStoredPreset?.baseUrl,
    detailStoredPreset?.model,
    clearDraftKey,
    onClearTestDiag,
  ]);

  const closeConfig = useCallback(() => {
    setConfigOpen(false);
    setShowApiKey(false);
    setEditingKey(false);
    clearDraftKey();
    onClearTestDiag();
  }, [clearDraftKey, onClearTestDiag]);

  const openConfigFor = useCallback(
    (targetId: CloudSttPresetId, focusTarget: "key" | "model" | null = null) => {
      if (disabled) return;
      focusTargetRef.current = focusTarget;
      setDetailPresetId(targetId);
      setShowApiKey(false);
      setEditingKey(false);
      onClearTestDiag();
      setConfigOpen(true);
    },
    [disabled, onClearTestDiag],
  );

  useEffect(() => {
    if (!configOpen) return;
    const focusTarget = focusTargetRef.current;
    focusTargetRef.current = null;
    const raf = window.requestAnimationFrame(() => {
      if (focusTarget === "model" && modelInputRef.current) {
        modelInputRef.current.focus({ preventScroll: true });
      } else if (focusTarget === "key" && localKeyInputRef.current) {
        localKeyInputRef.current.focus({ preventScroll: true });
      } else {
        dialogRef.current?.focus({ preventScroll: true });
      }
    });
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      closeConfig();
    };
    const onSettingsBack = (event: Event) => {
      if (event.defaultPrevented) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      closeConfig();
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("ramulus:settings-back", onSettingsBack);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("ramulus:settings-back", onSettingsBack);
    };
  }, [configOpen, closeConfig]);

  const detailEffectiveModel = draftModel.trim() || detailPreset.defaultModel;
  const detailEffectiveBaseUrl = draftBaseUrl.trim() || detailPreset.defaultBaseUrl;
  const isBaseUrlOverridden =
    Boolean(detailPreset.defaultBaseUrl) &&
    Boolean(draftBaseUrl.trim()) &&
    draftBaseUrl.trim() !== detailPreset.defaultBaseUrl;
  const hasDraftKey = Boolean(draftApiKey.trim());

  draftRef.current = {
    preset: detailPreset.id,
    baseUrl: detailEffectiveBaseUrl,
    model: detailEffectiveModel,
    ...(hasDraftKey ? { apiKey: draftApiKey.trim() } : {}),
    hasSavedKey: detailHasSavedKey,
  };

  const canTestDetail = Boolean(
    !disabled && (detailHasSavedKey || hasDraftKey) && detailEffectiveBaseUrl && detailEffectiveModel,
  );

  const patchPreset = async (
    targetPresetId: CloudSttPresetId,
    patch: { model?: string; baseUrl?: string },
    key: string,
  ) => {
    if (disabled) return false;
    const ok = await onPatch({ cloudStt: { preset: targetPresetId, presets: { [targetPresetId]: patch } } }, key);
    if (ok) onClearTestDiag();
    return ok;
  };

  const saveModel = () => {
    const value = draftModel.trim();
    if (!value || value === (detailStoredPreset?.model ?? detailPreset.defaultModel)) return;
    void patchPreset(detailPreset.id, { model: value }, "cloudStt.model");
  };

  const saveBaseUrl = () => {
    const value = draftBaseUrl.trim();
    if (value === (detailStoredPreset?.baseUrl ?? detailPreset.defaultBaseUrl)) return;
    void patchPreset(detailPreset.id, { baseUrl: value }, "cloudStt.baseUrl");
  };

  const selectProviderFromMenu = (item: CloudSttPresetDef) => {
    if (disabled) return;
    const isConfigured = Boolean(cloudStatus?.configuredPresets.includes(item.id));
    const stored = cloudConfig.presets?.[item.id];
    const hasEndpoint = Boolean(stored?.baseUrl?.trim() || item.defaultBaseUrl);
    const hasModel = Boolean(stored?.model?.trim() || item.defaultModel);
    const needsSetup = !isConfigured || !hasEndpoint || !hasModel;

    if (item.id !== activePreset.id) {
      clearDraftKey(detailPreset.id);
      setShowApiKey(false);
      setEditingKey(false);
      void onPatch({ cloudStt: { preset: item.id } }, "cloudStt.preset").then((ok) => {
        if (ok) {
          onClearTestDiag();
          triggerHaptic(api.platform, api.ui, "selection");
        }
      });
    } else {
      triggerHaptic(api.platform, api.ui, "selection");
    }

    if (needsSetup) {
      openConfigFor(item.id, !isConfigured ? "key" : null);
    }
  };

  const openProviderMenu = (anchor: HTMLElement) => {
    const cnPresets = CLOUD_STT_PRESETS.filter((item) => item.cnDirect);
    const globalPresets = CLOUD_STT_PRESETS.filter((item) => !item.cnDirect);
    const toMenuItem = (item: CloudSttPresetDef): MenuItem => {
      const isConfigured = Boolean(cloudStatus?.configuredPresets.includes(item.id));
      return {
        label: presetName(t, item),
        mark: <ProviderMark presetId={item.id} configured={isConfigured} />,
        checked: item.id === activePreset.id,
        run: () => selectProviderFromMenu(item),
      };
    };
    const items: MenuItem[] = [...cnPresets.map(toMenuItem), { sep: true }, ...globalPresets.map(toMenuItem)];
    api.overlays.menu(anchor, items, { align: "end", cls: "wide voice-picker-menu", toggle: true });
  };

  const openMainModelMenu = (anchor: HTMLElement) => {
    const items: MenuItem[] = activePreset.suggestedModels.map((model) => ({
      label: model,
      ...(modelNote(t, model) ? { sub: modelNote(t, model) ?? undefined } : {}),
      checked: activeEffectiveModel === model,
      run: () => {
        setDraftModel(model);
        void patchPreset(activePreset.id, { model }, "cloudStt.model");
      },
    }));
    api.overlays.menu(anchor, items, { align: "end", cls: "wide voice-picker-menu", toggle: true });
  };

  const saveApiKey = () => {
    const value = draftApiKey.trim();
    if (!value || disabled) return;
    const targetPreset = detailPreset.id;
    void onPatch({ cloudStt: { preset: targetPreset }, cloudSttApiKey: value }, "cloudStt.apiKey.save").then((ok) => {
      if (!ok) return;
      clearDraftKey(targetPreset);
      setShowApiKey(false);
      setEditingKey(false);
      onClearTestDiag();
      triggerHaptic(api.platform, api.ui, "selection");
      api.overlays.toast(t("voice.cloud.keySaved", { provider: detailDisplayName }), { kind: "ok" });
    });
  };

  const clearApiKey = () => {
    if (!detailHasSavedKey || disabled) return;
    const targetPreset = detailPreset.id;
    void onPatch({ cloudStt: { preset: targetPreset }, cloudSttApiKey: null }, "cloudStt.apiKey.clear").then((ok) => {
      if (!ok) return;
      clearDraftKey(targetPreset);
      setShowApiKey(false);
      setEditingKey(false);
      onClearTestDiag();
      triggerHaptic(api.platform, api.ui, "selection");
      api.overlays.toast(t("voice.cloud.keyCleared", { provider: detailDisplayName }), { kind: "info" });
    });
  };

  const handleDone = () => {
    saveBaseUrl();
    if (detailPreset.id === "custom_openai") saveModel();
    closeConfig();
  };

  const showKeyEditor = !detailHasSavedKey || editingKey;

  const configModal = configOpen ? (
    <div
      className="veil centered voice-config-veil"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) handleDone();
      }}
    >
      <div
        ref={dialogRef}
        className="dlg voice-config-dlg"
        role="dialog"
        aria-modal="true"
        aria-label={detailDisplayName}
        tabIndex={-1}
      >
        <header className="dlg-h voice-dlg-h">
          <ProviderMark presetId={detailPreset.id} configured={detailHasSavedKey} size="lg" />
          <div className="voice-dlg-head-copy">
            <h3 className="ell">{detailDisplayName}</h3>
          </div>
          <button type="button" className="ibtn sm" aria-label={t("common.close")} onClick={handleDone}>
            <Icon name="x" cls="sm" />
          </button>
        </header>

        <div className="dlg-b voice-dlg-b">
          <div className="voice-dlg-fields">
            {/* API Key */}
            <div className="voice-dlg-field" data-setting="voice.cloudApiKey" tabIndex={-1}>
              <div className="voice-sheet-field-head">
                <label htmlFor={keyInputId}>{t("voice.cloud.apiKey")}</label>
                {editingKey ? (
                  <button
                    type="button"
                    className="btn xs ghost voice-cloud-quiet-act"
                    disabled={disabled}
                    onClick={() => {
                      clearDraftKey(detailPreset.id);
                      setShowApiKey(false);
                      setEditingKey(false);
                    }}
                  >
                    {t("common.cancel")}
                  </button>
                ) : detailKeyUrl ? (
                  <button
                    type="button"
                    className="voice-key-ext-link"
                    onClick={() => openExternalUrl(detailKeyUrl, api.platform)}
                  >
                    <span>{t("voice.cloud.getApiKey")}</span>
                    <Icon name="externalLink" cls="xs" />
                  </button>
                ) : null}
              </div>
              {showKeyEditor ? (
                <div className="voice-cloud-key-ctl is-sheet">
                  <div className="input-wrap voice-cloud-secret-wrap">
                    <input
                      ref={assignKeyInputRef}
                      id={keyInputId}
                      name="ramulus-cloud-stt-api-key"
                      type={showApiKey ? "text" : "password"}
                      className="mono"
                      autoComplete="new-password"
                      data-1p-ignore="true"
                      data-lpignore="true"
                      spellCheck={false}
                      disabled={disabled}
                      value={draftApiKey}
                      placeholder={
                        detailHasSavedKey
                          ? t("voice.cloud.replaceKeyPlaceholder")
                          : t(messageKey(keyPlaceholderKeys[detailPreset.id]))
                      }
                      onChange={(event) => {
                        const value = event.currentTarget.value;
                        setDraftApiKey(value);
                        draftPresetRef.current = detailPreset.id;
                        onDraftKeyChange?.(Boolean(value.trim()));
                      }}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                          event.preventDefault();
                          saveApiKey();
                        } else if (event.key === "Escape" && editingKey) {
                          event.preventDefault();
                          event.stopPropagation();
                          clearDraftKey(detailPreset.id);
                          setShowApiKey(false);
                          setEditingKey(false);
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="ibtn sm voice-cloud-eye-btn"
                      disabled={disabled}
                      aria-pressed={showApiKey}
                      aria-label={showApiKey ? t("voice.cloud.hideKey") : t("voice.cloud.showKey")}
                      data-tip={showApiKey ? t("voice.cloud.hide") : t("voice.cloud.show")}
                      onClick={() => setShowApiKey((value) => !value)}
                    >
                      <Icon name={showApiKey ? "unlock" : "read"} cls="xs" />
                    </button>
                  </div>
                  <button
                    type="button"
                    className="btn sm primary voice-cloud-save-btn"
                    disabled={disabled || !hasDraftKey}
                    onClick={saveApiKey}
                  >
                    {t("voice.cloud.save")}
                  </button>
                </div>
              ) : (
                <div className="voice-cloud-key-saved is-sheet">
                  <button
                    type="button"
                    className="voice-key-masked-btn"
                    disabled={disabled}
                    onClick={() => {
                      setEditingKey(true);
                      window.setTimeout(() => localKeyInputRef.current?.focus(), 0);
                    }}
                  >
                    <span className="voice-status-dot is-ok" aria-hidden="true" />
                    <span className="mono ell">{detailSavedKeyHint ?? t("voice.cloud.savedKey")}</span>
                  </button>
                  <div className="voice-cloud-key-saved-acts">
                    <button
                      type="button"
                      className="btn xs ghost voice-cloud-quiet-act"
                      disabled={disabled}
                      onClick={() => {
                        setEditingKey(true);
                        window.setTimeout(() => localKeyInputRef.current?.focus(), 0);
                      }}
                    >
                      {t("common.edit")}
                    </button>
                    <button
                      type="button"
                      className="btn xs ghost voice-cloud-quiet-act is-danger"
                      disabled={disabled}
                      onClick={clearApiKey}
                    >
                      {t("voice.cloud.clear")}
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Base URL */}
            <div className="voice-dlg-field" data-setting="voice.cloudBaseUrl" tabIndex={-1}>
              <div className="voice-sheet-field-head">
                <label htmlFor={baseUrlInputId}>{t("voice.cloud.baseUrl")}</label>
                {isBaseUrlOverridden ? (
                  <button
                    type="button"
                    className="btn xs ghost voice-cloud-reset-link"
                    disabled={disabled}
                    onClick={() => {
                      setDraftBaseUrl(detailPreset.defaultBaseUrl);
                      void patchPreset(detailPreset.id, { baseUrl: detailPreset.defaultBaseUrl }, "cloudStt.baseUrl");
                    }}
                  >
                    <Icon name="reset" cls="xs" />
                    <span>{t("voice.cloud.restoreAddress")}</span>
                  </button>
                ) : null}
              </div>
              <input
                ref={baseUrlInputRef}
                id={baseUrlInputId}
                type="url"
                className="input mono voice-sheet-input"
                autoComplete="off"
                spellCheck={false}
                disabled={disabled}
                value={draftBaseUrl}
                placeholder={detailPreset.defaultBaseUrl || t("voice.cloud.baseUrlPlaceholder")}
                onChange={(event) => setDraftBaseUrl(event.currentTarget.value)}
                onBlur={saveBaseUrl}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    saveBaseUrl();
                  }
                }}
              />
            </div>

            {/* Model input only for custom_openai (built-in providers pick models on the main page) */}
            {detailPreset.id === "custom_openai" ? (
              <div className="voice-dlg-field" data-setting="voice.cloudModel" tabIndex={-1}>
                <div className="voice-sheet-field-head">
                  <label htmlFor={modelInputId}>{t("voice.cloud.model")}</label>
                </div>
                <input
                  ref={modelInputRef}
                  id={modelInputId}
                  type="text"
                  className="input mono voice-sheet-input"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={disabled}
                  value={draftModel}
                  placeholder={t("voice.cloud.modelPlaceholder")}
                  onChange={(event) => setDraftModel(event.currentTarget.value)}
                  onBlur={saveModel}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                      event.preventDefault();
                      saveModel();
                    }
                  }}
                />
              </div>
            ) : null}
          </div>

          {cloudTestDiag ? (
            <div
              className={`voice-cloud-diag is-${cloudTestDiag.ok ? "ok" : "error"}`}
              role={cloudTestDiag.ok ? "status" : "alert"}
            >
              <div className={`voice-cloud-diag-ic is-${cloudTestDiag.ok ? "ok" : "error"}`} aria-hidden="true">
                <Icon name={cloudTestDiag.ok ? "check" : "shield"} cls="xs" />
              </div>
              <div className="voice-cloud-diag-body">
                <div className="voice-cloud-diag-head">
                  <strong>
                    {cloudTestDiag.ok && /^Connected\s*\(\d+\s*ms\)\.?$/i.test(cloudTestDiag.message)
                      ? t("voice.cloud.connected")
                      : cloudTestDiag.message}
                  </strong>
                  <span className={`tag num ${cloudTestDiag.ok ? "ok" : "err"}`}>
                    {`${cloudTestDiag.latencyMs} ms`}
                  </span>
                  {cloudTestDiag.code ? (
                    <span className={`tag mono${cloudTestDiag.ok ? "" : " err"}`}>{cloudTestDiag.code}</span>
                  ) : null}
                </div>
                {cloudTestDiag.detail ? <p className="voice-cloud-diag-detail">{cloudTestDiag.detail}</p> : null}
              </div>
              <button
                type="button"
                className="ibtn xs voice-cloud-diag-close"
                aria-label={t("voice.cloud.closeDiagnostic")}
                onClick={onClearTestDiag}
              >
                <Icon name="x" cls="xs" />
              </button>
            </div>
          ) : null}
        </div>

        <footer className="dlg-f voice-dlg-f">
          <button
            type="button"
            className="btn sm voice-sheet-test-btn"
            disabled={cloudTesting || !canTestDetail}
            onClick={onTestConnection}
          >
            {cloudTesting ? <span className="spin" /> : <Icon name="bolt" cls="xs" />}
            <span>{cloudTesting ? t("voice.cloud.testing") : t("voice.cloud.testConnection")}</span>
          </button>
          <span className="sp" />
          <button type="button" className="btn sm" onClick={handleDone}>
            {t("wizard.done")}
          </button>
        </footer>
      </div>
    </div>
  ) : null;

  return (
    <>
      <Row
        setting="voice.cloudPreset"
        cls="voice-prov-row"
        title={t("voice.cloud.provider")}
        sub={
          <span className={`voice-prov-status-line${activeHasSavedKey ? " is-ok" : " is-warn"}`}>
            <span className={`voice-status-dot ${activeHasSavedKey ? "is-ok" : "is-warn"}`} aria-hidden="true" />
            <span className={activeHasSavedKey && activeSavedKeyHint ? "mono" : undefined}>
              {activeHasSavedKey ? (activeSavedKeyHint ?? t("voice.cloud.savedKey")) : t("voice.cloud.missingKeySub")}
            </span>
          </span>
        }
      >
        <div className="voice-prov-ctl">
          <button
            type="button"
            className="voice-picker-btn voice-prov-select"
            aria-haspopup="menu"
            aria-label={`${t("voice.cloud.provider")}: ${activeDisplayName}`}
            disabled={disabled}
            onClick={(event) => openProviderMenu(event.currentTarget)}
          >
            <ProviderMark presetId={activePreset.id} />
            <span className="voice-picker-label ell">{activeDisplayName}</span>
            <Icon name="down" cls="xs voice-picker-chev" />
          </button>
          <button
            type="button"
            className={`btn sm voice-prov-cfg-btn${activeNeedsConfig ? " primary" : ""}`}
            disabled={disabled}
            onClick={() => openConfigFor(activePreset.id, !activeHasSavedKey ? "key" : null)}
          >
            <Icon name="key" cls="xs" />
            <span>
              {activeNeedsConfig
                ? activeHasSavedKey
                  ? t("voice.cloud.completeConfig")
                  : t("voice.cloud.configureKey")
                : t("voice.cloud.configure")}
            </span>
          </button>
        </div>
      </Row>

      <Row setting="voice.cloudModel" title={t("voice.cloud.model")}>
        {activePreset.id === "custom_openai" ? (
          <button
            type="button"
            className="voice-picker-btn voice-provider-trigger"
            aria-haspopup="dialog"
            aria-label={`${t("voice.cloud.model")}: ${activeEffectiveModel || t("voice.cloud.notSet")}`}
            disabled={disabled}
            onClick={() => openConfigFor("custom_openai", "model")}
          >
            <Icon name="sparkles" cls="xs voice-picker-ic" />
            <span className={`voice-picker-label ell${activeEffectiveModel ? " mono" : ""}`}>
              {activeEffectiveModel || t("voice.cloud.notSet")}
            </span>
            <Icon name="chev" cls="xs voice-picker-chev" />
          </button>
        ) : activePreset.suggestedModels.length > 1 ? (
          <button
            type="button"
            className="voice-picker-btn"
            aria-haspopup="menu"
            aria-label={`${t("voice.cloud.model")}: ${activeEffectiveModel}`}
            disabled={disabled}
            onClick={(event) => openMainModelMenu(event.currentTarget)}
          >
            <Icon name="sparkles" cls="xs voice-picker-ic" />
            <span className="voice-picker-label ell mono">{activeEffectiveModel}</span>
            <Icon name="down" cls="xs voice-picker-chev" />
          </button>
        ) : (
          <span className="voice-static-val mono" title={activeEffectiveModel}>
            <Icon name="sparkles" cls="xs voice-picker-ic" />
            <span className="ell">{activeEffectiveModel}</span>
          </span>
        )}
      </Row>

      {languageRow}

      <Row setting="voice.cloudFallbackToLocal" title={t("voice.cloud.fallbackToLocal")}>
        <button
          type="button"
          className="switch"
          role="switch"
          aria-label={t("voice.cloud.fallbackToLocal")}
          aria-checked={cloudConfig.fallbackToLocal}
          disabled={disabled}
          onClick={() => {
            void onPatch(
              { cloudStt: { fallbackToLocal: !cloudConfig.fallbackToLocal } },
              "cloudStt.fallbackToLocal",
            );
          }}
        />
      </Row>

      {vocabularyRow}

      {configModal && typeof document !== "undefined" ? createPortal(configModal, document.body) : null}
    </>
  );
}
