import {createContext, useContext, useId, type ComponentProps, type ReactNode} from 'react';
import {ChevronDown} from 'lucide-react';

const FieldLabelContext = createContext('');

export function Field({label, children, wide = false}: {label: string; children: ReactNode; wide?: boolean}) {
  const labelId = useId();
  return (
    <label className={'se-field' + (wide ? ' se-wide' : '')}>
      <span id={labelId}>{label}</span>
      <FieldLabelContext.Provider value={labelId}>{children}</FieldLabelContext.Provider>
    </label>
  );
}

export function FieldSelect(props: ComponentProps<'select'>) {
  const labelId = useContext(FieldLabelContext);
  return (
    <span className="se-select">
      <select aria-labelledby={labelId} {...props} />
      <ChevronDown aria-hidden="true" />
    </span>
  );
}
