import type { SessionConfigOption } from "@agentclientprotocol/sdk";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@exterior/ui/select";
import { Switch } from "@exterior/ui/switch";
import { useAcpState, type AcpClient } from "@/acp/use-acp-runtime";
import {
  ModelSelector,
  ModelSelectorContent,
  ModelSelectorRoot,
  ModelSelectorTrigger,
} from "@/components/assistant-ui/elements/model-selector.aui";

type SelectConfigOption = Extract<SessionConfigOption, { type: "select" }>;
type Choice = { value: string; name: string; description?: string | null };

function flattenChoices(option: SelectConfigOption): Choice[] {
  return option.options.flatMap((item) => ("group" in item ? item.options : [item]));
}

function findSelectOption(
  options: readonly SessionConfigOption[],
  category: string,
): SelectConfigOption | undefined {
  return options.find(
    (option): option is SelectConfigOption => option.type === "select" && option.category === category,
  );
}

export function SessionControls({ acp }: { acp: AcpClient }) {
  const status = useAcpState(acp, (state) => state.status);
  const activeSessionId = useAcpState(acp, (state) => state.activeSessionId);
  const loading = useAcpState(acp, (state) => state.loading);
  const modes = useAcpState(acp, (state) => state.modes);
  const configOptions = useAcpState(acp, (state) => state.configOptions);
  const readOnly = status !== "ready" || !activeSessionId || loading;

  const modelOption = findSelectOption(configOptions, "model");
  const effortOption = findSelectOption(configOptions, "thought_level");
  const modeOption = findSelectOption(configOptions, "mode");
  const otherOptions = configOptions.filter(
    (option) => option !== modelOption && option !== effortOption && option !== modeOption,
  );

  return (
    <div className="flex min-w-0 items-center gap-0.5">
      {modelOption && (
        <ModelSelector
          variant="ghost"
          size="sm"
          disabled={readOnly}
          className="h-7 min-w-0 max-w-44 shrink gap-1 px-1.5 text-xs text-muted-foreground hover:text-foreground [&>span]:truncate"
          contentClassName="w-72"
          models={flattenChoices(modelOption).map((choice) => ({ id: choice.value, name: choice.name }))}
          value={modelOption.currentValue}
          onValueChange={(value) => void acp.setConfigOption(modelOption.id, value)}
        />
      )}
      {effortOption && (
        <OptionPicker
          value={effortOption.currentValue}
          choices={flattenChoices(effortOption)}
          disabled={readOnly}
          contentClassName="w-40"
          onChange={(value) => void acp.setConfigOption(effortOption.id, value)}
        />
      )}
      {modes ? (
        <OptionPicker
          value={modes.currentModeId}
          choices={modes.availableModes.map((mode) => ({
            value: mode.id,
            name: mode.name,
            description: mode.description,
          }))}
          disabled={readOnly}
          contentClassName="w-64"
          onChange={(value) => void acp.setMode(value)}
        />
      ) : (
        modeOption && (
          <OptionPicker
            value={modeOption.currentValue}
            choices={flattenChoices(modeOption)}
            disabled={readOnly}
            contentClassName="w-64"
            onChange={(value) => void acp.setConfigOption(modeOption.id, value)}
          />
        )
      )}
      {otherOptions.map((option) =>
        option.type === "boolean" ? (
          <label
            key={option.id}
            className="flex shrink-0 items-center gap-1 px-1 text-xs"
            title={option.description ?? undefined}
          >
            <span className="text-muted-foreground">{option.name}</span>
            <Switch
              checked={option.currentValue}
              disabled={readOnly}
              onCheckedChange={(checked) => void acp.setConfigOption(option.id, checked)}
            />
          </label>
        ) : (
          <ChoiceSelect
            key={option.id}
            label={option.name}
            value={option.currentValue}
            choices={flattenChoices(option)}
            disabled={readOnly}
            onChange={(value) => void acp.setConfigOption(option.id, value)}
          />
        ),
      )}
    </div>
  );
}

function OptionPicker({
  value,
  choices,
  disabled,
  contentClassName,
  onChange,
}: {
  value: string;
  choices: readonly Choice[];
  disabled: boolean;
  contentClassName: string;
  onChange: (value: string) => void;
}) {
  const models = choices.map((choice) => ({
    id: choice.value,
    name: choice.name,
    description: choice.description ?? undefined,
  }));
  return (
    <ModelSelectorRoot models={models} value={value} onValueChange={onChange}>
      <ModelSelectorTrigger
        variant="ghost"
        size="sm"
        disabled={disabled}
        className="h-7 shrink-0 gap-1 px-1.5 text-xs text-muted-foreground hover:text-foreground"
      />
      <ModelSelectorContent className={contentClassName} />
    </ModelSelectorRoot>
  );
}

function ChoiceSelect({
  label,
  value,
  choices,
  disabled,
  onChange,
}: {
  label: string;
  value: string;
  choices: readonly Choice[];
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const items = choices.map((choice) => ({ value: choice.value, label: choice.name }));
  return (
    <label className="flex shrink-0 items-center gap-1 text-xs">
      <span className="text-muted-foreground">{label}</span>
      <Select
        items={items}
        value={value}
        disabled={disabled}
        onValueChange={(next) => {
          if (next) onChange(next);
        }}
      >
        <SelectTrigger size="sm" className="h-7 min-w-24">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {items.map((item) => (
            <SelectItem key={item.value} value={item.value}>
              {item.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </label>
  );
}
