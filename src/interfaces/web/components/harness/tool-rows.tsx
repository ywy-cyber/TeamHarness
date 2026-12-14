import type { ToolEntry } from "@/lib/harness-api";

export function ToolRows({catalog, allowed, selected, disabled, onChange}: {
    catalog: ToolEntry[];
    allowed: string[];
    selected: string[];
    disabled: boolean;
    onChange: (tools: string[]) => void;
}) {
    return <div className="divide-y divide-border overflow-hidden rounded-lg border border-border">
        {catalog.map(({name, description, required}) => {
            const unavailable = !required && !allowed.includes(name);
            const locked = required || unavailable || disabled;
            return <label key={name} className={`grid gap-x-4 gap-y-1 px-3 py-2.5 text-sm md:grid-cols-[20rem_1fr] md:items-center ${locked ? "cursor-not-allowed bg-muted/20" : "cursor-pointer hover:bg-muted/50"}`}>
                <span className="flex items-center gap-2">
                    <input type="checkbox" aria-label={name} disabled={locked} checked={required || (!unavailable && selected.includes(name))}
                        className="size-4 shrink-0 accent-primary disabled:accent-gray-500 disabled:opacity-70 disabled:grayscale"
                        onChange={event => {
                            if (!locked) onChange(event.target.checked ? [...selected, name] : selected.filter(item => item !== name));
                        }} />
                    <code className="break-all text-xs">{name}</code>
                    {(required || unavailable) && <span className="ml-auto text-xs text-muted-foreground">{required ? "必需" : "不可用"}</span>}
                </span>
                <span className="pl-6 text-xs leading-5 text-muted-foreground md:pl-0">{description}</span>
            </label>;
        })}
    </div>;
}
