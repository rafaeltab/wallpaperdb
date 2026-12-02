import { useState } from 'react';

export function IgnoredCiChecks({
  names,
  rules,
  change,
}: {
  names: readonly string[];
  rules: readonly string[];
  change: (rules: readonly string[]) => void;
}) {
  const [selected, select] = useState('');
  const available = names.filter((name) => !rules.includes(name));
  const canAdd = available.includes(selected);
  return (
    <fieldset>
      <legend>Ignored CI checks</legend>
      <p>Excluded from Factory CI status, readiness, repair and rerun decisions.</p>
      <label>
        Observed check
        <select value={canAdd ? selected : ''} onChange={(event) => select(event.target.value)}>
          <option value="">Select a check</option>
          {available.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
      </label>
      <button
        type="button"
        disabled={!canAdd}
        onClick={() => {
          if (!canAdd) return;
          change([...rules, selected].sort());
          select('');
        }}
      >
        Add rule
      </button>
      {rules.length > 0 && (
        <ul>
          {rules.map((name) => (
            <li key={name}>
              {name}
              {!names.includes(name) && ' (not recently observed)'}{' '}
              <button
                type="button"
                aria-label={`Remove ${name}`}
                onClick={() => change(rules.filter((rule) => rule !== name))}
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
    </fieldset>
  );
}
