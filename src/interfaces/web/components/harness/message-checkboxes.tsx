import { ListFilter } from "lucide-react";

export function MessageCheckboxes<Category extends string>({label, categories, selected, onChange, count, total}: {
  label: string;
  categories: readonly Category[];
  selected: readonly Category[];
  onChange: (selection: readonly Category[]) => void;
  count?: number;
  total?: number;
}) {
  const all = selected.length === categories.length;
  const style = "flex cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-1 text-xs text-muted-foreground select-none hover:bg-muted has-checked:text-foreground";
  return <div role="group" aria-label={label} className="flex flex-wrap items-center gap-1.5">
    {total === undefined ? <span className="w-12 text-xs font-medium">{label}</span>
      : <ListFilter aria-hidden="true" className="mr-1 size-3.5 text-muted-foreground" />}
    <label className={style}>
      <input type="checkbox" className="size-3.5 cursor-pointer accent-primary"
        ref={input => { if (input) input.indeterminate = selected.length > 0 && !all; }}
        checked={all} onChange={event => onChange(event.currentTarget.checked ? categories : [])} />
      全选
    </label>
    {categories.map(category => (
      <label key={category} className={style}>
        <input type="checkbox" className="size-3.5 cursor-pointer accent-primary"
          checked={selected.includes(category)}
          onChange={event => onChange(event.currentTarget.checked
            ? [...selected, category] : selected.filter(item => item !== category))} />
        {category}
      </label>
    ))}
    {total !== undefined && <span className="ml-auto text-[11px] text-muted-foreground tabular-nums">{count} / {total}</span>}
  </div>;
}
