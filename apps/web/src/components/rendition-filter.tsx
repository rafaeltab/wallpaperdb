import { FilterChoice } from '@/components/filter-choice';
import { RENDITION_OPTIONS, type RenditionSelection } from '@/features/browse';

export function RenditionFilter({
  value,
  onChange,
}: {
  value: RenditionSelection;
  onChange: (changes: RenditionSelection) => void;
}) {
  return (
    <div className="flex flex-col gap-3">
      <p className="text-xs text-muted-foreground">
        Find wallpapers you can get with all of these together, even if they were uploaded
        differently.
      </p>
      <div className="flex flex-wrap gap-x-8 gap-y-4">
        <FilterChoice
          label="Format"
          options={RENDITION_OPTIONS.format}
          value={value.format}
          onChange={(format) => onChange({ format })}
        />
        <FilterChoice
          label="Dynamic range"
          options={RENDITION_OPTIONS.range}
          value={value.range}
          onChange={(range) => onChange({ range })}
        />
        <FilterChoice
          label="Motion"
          options={RENDITION_OPTIONS.motion}
          value={value.motion}
          onChange={(motion) => onChange({ motion })}
        />
        <FilterChoice
          label="Transparency"
          options={RENDITION_OPTIONS.transparency}
          value={value.transparency}
          onChange={(transparency) => onChange({ transparency })}
        />
      </div>
    </div>
  );
}
