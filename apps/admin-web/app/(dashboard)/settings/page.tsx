'use client';

import { useQueryClient } from '@tanstack/react-query';
import { navigationItems } from '@/components/DashboardSidebar';
import { GlassCard } from '@/components/glass/GlassCard';
import { useMe } from '@/hooks/useMe';
import { usePrefs } from '@/hooks/usePrefs';
import { formatDate } from '@/lib/format';
import { formatMoney } from '@/lib/money';
import { navVisible } from '@/lib/permissions';
import { CHOICES, setPrefs, type Prefs } from '@/lib/prefs';

type Key = keyof typeof CHOICES;

interface Setting {
  key: Key;
  name: string;
  hint?: string;
  /** [allowed value, its text], in the order shown. */
  options: [string, string][];
}

const ON_OFF: [string, string][] = [['on', 'Uključeno'], ['off', 'Isključeno']];

const SECTIONS: { title: string; settings: Setting[] }[] = [
  {
    title: 'Izgled',
    settings: [
      { key: 'accent', name: 'Boja naglaska', options: [['amber', 'Ćilibar'], ['blue', 'Plava'], ['green', 'Zelena'], ['violet', 'Ljubičasta']] },
      { key: 'scale', name: 'Veličina prikaza', hint: 'Tekst i razmaci zajedno.', options: [['small', 'Manja'], ['normal', 'Standardna'], ['large', 'Veća']] },
      { key: 'density', name: 'Gustina', options: [['comfortable', 'Prozračno'], ['compact', 'Zbijeno']] },
      { key: 'corners', name: 'Uglovi', options: [['round', 'Zaobljeni'], ['sharp', 'Oštri']] },
      { key: 'motion', name: 'Animacije', options: [['system', 'Kao na uređaju'], ['off', 'Isključene']] },
    ],
  },
  {
    title: 'Meni i ljuska',
    settings: [
      { key: 'menu', name: 'Bočni meni', hint: 'Na širokom ekranu.', options: [['wide', 'Sa nazivima'], ['narrow', 'Samo ikone']] },
      { key: 'dock', name: 'Brze akcije pri dnu', options: ON_OFF },
    ],
  },
  {
    title: 'Tabele i formati',
    settings: [
      { key: 'pageSize', name: 'Redova po strani', options: [['25', '25'], ['50', '50'], ['100', '100'], ['200', '200']] },
      { key: 'stripes', name: 'Naizmenično senčeni redovi', options: ON_OFF },
      { key: 'dateFormat', name: 'Datum', options: [['dmy', '31.12.2026'], ['long', '31. dec 2026.'], ['iso', '2026-12-31']] },
      { key: 'thousands', name: 'Hiljade u iznosima', options: [['dot', '1.234,56'], ['space', '1 234,56']] },
    ],
  },
  {
    title: 'Kontrolna tabla',
    settings: [
      { key: 'welcome', name: 'Kartica dobrodošlice', options: ON_OFF },
      { key: 'period', name: 'Početni period', options: [['today', 'Danas'], ['7', '7 dana'], ['30', '30 dana']] },
    ],
  },
  { title: 'Prijava', settings: [{ key: 'loginBackdrop', name: 'Živa pozadina', hint: 'Ekran za prijavu na ovom uređaju.', options: ON_OFF }] },
];

const PANELS = { kpi: 'Brojke na vrhu', charts: 'Grafikoni pretplata', installations: 'Najnovije instalacije', key: 'Ključ za potpisivanje', numbers: 'Brojevi po proizvodu' };

/** One "show these" group: every box starts ticked, unticking adds the id to the hidden list. */
function ShowList({ name, hidden, items, onChange }: { name: string; hidden: string[]; items: [string, string][]; onChange: (hidden: string[]) => void }) {
  return (
    <fieldset className="setting">
      <legend className="setting-name">{name}</legend>
      <div className="setting-options">
        {items.map(([id, label]) => (
          <label key={id} className="option">
            <input type="checkbox" checked={!hidden.includes(id)} onChange={(e) => onChange(e.target.checked ? hidden.filter((h) => h !== id) : [...hidden, id])} />
            {label}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

export default function SettingsPage() {
  const prefs = usePrefs();
  const queryClient = useQueryClient();
  const { data: me } = useMe();
  // The dashboard and this page cannot be hidden: without them there is no way back.
  const menuItems = navigationItems
    .filter((i) => navVisible(me, i) && i.href !== '/dashboard' && i.href !== '/settings')
    .map((i): [string, string] => [i.href, i.label]);

  function change(key: Key, value: string) {
    setPrefs({ [key]: value } as Partial<Prefs>);
    // Cached lists were fetched with the old page size.
    if (key === 'pageSize') void queryClient.invalidateQueries();
  }

  return (
    <div className="page">
      <h1 className="page-title-sr">Podešavanja</h1>
      <p className="page-sub">Čuvaju se u ovom pregledaču i važe samo na ovom uređaju. Svetlu ili tamnu temu bira uređaj.</p>
      {SECTIONS.map((section) => (
        <GlassCard as="section" key={section.title} className="panel" aria-label={section.title}>
          <h2>{section.title}</h2>
          {section.settings.map((s) => (
            <fieldset key={s.key} className="setting">
              <legend className="setting-name">
                {s.name}
                {s.hint && <span className="setting-hint">{s.hint}</span>}
              </legend>
              <div className="setting-options">
                {s.options.map(([value, label]) => (
                  <label key={value} className="option">
                    <input type="radio" name={s.key} value={value} checked={prefs[s.key] === value} onChange={() => change(s.key, value)} />
                    {label}
                  </label>
                ))}
              </div>
            </fieldset>
          ))}
          {section.title === 'Meni i ljuska' && <ShowList name="Stavke u meniju" hidden={prefs.hiddenNav} items={menuItems} onChange={(hiddenNav) => setPrefs({ hiddenNav })} />}
          {section.title === 'Kontrolna tabla' && (
            <ShowList name="Delovi table" hidden={prefs.hiddenPanels} items={Object.entries(PANELS)} onChange={(hiddenPanels) => setPrefs({ hiddenPanels })} />
          )}
        </GlassCard>
      ))}
      <p className="page-sub" role="status">
        Primer: {formatDate('2026-12-31')} · {formatMoney(123456700, 'RSD')}
      </p>
      <div>
        <button type="button" className="btn-glass" onClick={() => { setPrefs('reset'); void queryClient.invalidateQueries(); }}>
          Vrati na početno
        </button>
      </div>
    </div>
  );
}
