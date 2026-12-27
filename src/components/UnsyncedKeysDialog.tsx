import type { KeyBinding, Layer } from '../types';
import type { UnsyncedKey } from '../services/usbService';

export type UnsyncedChoice = 'all' | 'edited' | 'cancel';

interface Props {
  keys: UnsyncedKey[];
  editedCount: number;
  layers: Layer[];
  onChoose: (choice: UnsyncedChoice) => void;
}

const MOD_LABEL: Record<string, string> = {
  lctrl: 'L⌃', lshift: 'L⇧', lalt: 'L⌥', lgui: 'L⌘',
  rctrl: 'R⌃', rshift: 'R⇧', ralt: 'R⌥', rgui: 'R⌘',
};

function describe(b: KeyBinding): string {
  const mods = (b.modifiers ?? []).map(m => MOD_LABEL[m] ?? m).join('');
  switch (b.type) {
    case 'none': return 'なし';
    case 'trans': return '透過';
    case 'momentary': return `押す間 L${b.layer ?? 0}`;
    case 'toggle': return `切替 L${b.layer ?? 0}`;
    case 'layer-tap': return `${b.tapLabel || b.label} (長押し L${b.layer ?? 0})`;
    case 'mod-tap': return `${b.tapLabel || b.label} (長押し ${mods || b.keyCode})`;
    default: return `${mods}${b.label || b.keyCode}`;
  }
}

// Two hold-taps can differ in nothing but the behavior behind them (lt6_j vs
// the standard one), which would list the same text on both sides.
function holdTapNote(k: UnsyncedKey, b: KeyBinding): string {
  return describe(k.editor) === describe(k.device) && b.behaviorName ? ` [${b.behaviorName}]` : '';
}

// Shown before a Write when keys the user did not touch differ from the
// device (see findUnsyncedKeys). Either side may be the right one, so both
// are listed and nothing is preselected.
export function UnsyncedKeysDialog({ keys, editedCount, layers, onChoose }: Props) {
  const base = layers.find(l => l.index === 0);
  // Positions are named after the base layer's key: "L04" means nothing to
  // someone looking at the keyboard, "T の位置" does.
  const positionName = (posId: string) => {
    const b = base?.keys.find(k => k.id === posId)?.binding;
    return (b && b.type !== 'none' && b.type !== 'trans' && (b.tapLabel || b.label)) || posId;
  };
  const groups = layers
    .map(layer => ({ layer, items: keys.filter(k => k.layerIndex === layer.index) }))
    .filter(g => g.items.length > 0);

  return (
    <div className="unsynced-overlay" role="dialog" aria-modal="true" aria-labelledby="unsynced-title">
      <div className="unsynced-dialog">
        <h2 id="unsynced-title">実機と違うキーが{keys.length}個あります</h2>
        <p>
          今回変更していないのに、Studio の表示と実機の中身が違うキーです。
          実機をリセットした、別のパソコンで変更した、Studio にファイルを読み込んだ、などのときに起こります。
          実機の方が正しいときは、中止してから Read を押すと Studio を実機に合わせられます。
        </p>
        <div className="unsynced-list">
          {groups.map(({ layer, items }) => (
            <section key={layer.index}>
              <h3>レイヤー{layer.index} {layer.name}</h3>
              <table>
                <thead><tr><th>位置</th><th>Studio</th><th>実機</th></tr></thead>
                <tbody>
                  {items.map(k => (
                    <tr key={k.rawKey}>
                      <td>{positionName(k.posId)}</td>
                      <td>{describe(k.editor)}{holdTapNote(k, k.editor)}</td>
                      <td>{describe(k.device)}{holdTapNote(k, k.device)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          ))}
        </div>
        <div className="unsynced-actions">
          <button className="btn btn-outline" onClick={() => onChoose('all')}>
            Studio の内容にそろえる（{keys.length + editedCount}個を書き込む）
          </button>
          <button className="btn btn-outline" onClick={() => onChoose('edited')}>
            {editedCount > 0 ? `今回変更した${editedCount}個だけ書き込む` : 'キーは書き込まず続ける'}
          </button>
          <button className="btn btn-outline" onClick={() => onChoose('cancel')}>中止</button>
        </div>
        <p className="unsynced-note">
          今の実機のキー配置は自動で保存されます。戻すときは File の「Write前バックアップ」で読み込んでから Write してください。
        </p>
      </div>
    </div>
  );
}
