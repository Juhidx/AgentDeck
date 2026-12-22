import type { AnalyticsTimeline } from '../../shared/analytics-timeline.js';
import type { OverlapPolicy, ReconciliationPreview } from '../../shared/analytics-portable.js';
import type {
  AnalyticsPreferences, ExportOptions, ExportPalette, ExportScale, ExportTheme, ProviderAnalyticsSnapshot,
} from '../../shared/analytics.js';
import { PROVIDER_CATALOG, type Provider } from '../../shared/providers.js';
import { keyed } from '../patch.js';
import { AnalyticsView } from './analytics-view.js';
import { analyticsCard, analyticsPicker, textNode, utf8ByteLength, utf8ToBase64, type UsageFormat } from './usage-components.js';
import { AnalyticsViewStore, type ExportPreviewState } from './view-store.js';

export type { ExportPreviewState };

export type ExportAction =
  | { type: 'analytics:previewExport'; requestId: number; kind: 'activity-heatmap' | 'amount-heatmap' | 'share-card' | 'markdown' | 'csv' | 'json'; options: ExportOptions }
  | { type: 'analytics:saveExport'; previewId: string }
  | { type: 'analytics:publishGitHub'; previewId: string; owner: string; repo: string; branch: string; path: string }
  | { type: 'analytics:listProjects' }
  | { type: 'analytics:cancelImport' }
  | { type: 'analytics:exportBackup'; scope: 'project'; projectKey: string }
  | { type: 'analytics:syncProjectLedger'; projectKey: string }
  | { type: 'analytics:setProjectLedger'; projectKey: string; enabled: boolean }
  | { type: 'analytics:exportBackup'; scope: 'overall' }
  | { type: 'analytics:previewImportBackup' }
  | { type: 'analytics:commitImportBackup'; importSealId: string; overlapPolicy?: OverlapPolicy };

const kindChoices: readonly (readonly [ExportOptions['kind'], string])[] = [
  ['activity-heatmap', 'Combined Activity Heatmap (tokens)'],
  ['amount-heatmap', 'API-Equivalent Amount Heatmap (separate rows)'],
  ['share-card', 'Share Card (summary SVG)'],
  ['summary-table', 'Summary Table (data export)'],
];

const formatChoices: readonly (readonly [ExportOptions['format'], string])[] = [
  ['svg', 'SVG (vector)'],
  ['md', 'Markdown (.md)'],
  ['csv', 'CSV (.csv)'],
  ['json', 'JSON (.json)'],
];

const periodChoices: readonly (readonly [ExportOptions['period'], string])[] = [
  ['today', 'Today'],
  ['7d', '7 Days'],
  ['30d', '30 Days'],
  ['all', 'All Time'],
];

const rangeChoices: readonly (readonly ['30' | '90' | '365', string])[] = [
  ['30', '30 days'],
  ['90', '90 days'],
  ['365', '365 days'],
];

const scaleChoices: readonly (readonly [ExportScale, string])[] = [
  ['linear', 'Linear'],
  ['quantile', 'Quantile buckets'],
  ['log', 'Logarithmic'],
];

const paletteChoices: readonly (readonly [ExportPalette, string])[] = [
  ['ocean', 'Ocean'],
  ['amber', 'Amber'],
  ['violet', 'Violet'],
];

const themeChoices: readonly (readonly [ExportTheme, string])[] = [
  ['dark', 'Dark'],
  ['light', 'Light'],
];

export class ExportView extends AnalyticsView {
  readonly label = 'Export';
  private scope: 'provider' | 'compare' = 'compare';
  private kind: ExportOptions['kind'] = 'activity-heatmap';
  private format: ExportOptions['format'] = 'svg';
  private period: ExportOptions['period'] = '30d';
  private rangeDays: 30 | 90 | 365 = 90;
  private readonly sections = new Set<NonNullable<ExportOptions['sections']>[number]>(['tokens', 'cost', 'coverage']);
  private scale: ExportScale = 'quantile';
  private palette: ExportPalette = 'ocean';
  private theme: ExportTheme = 'dark';
  private importSeal?: string;
  private overlapPolicy: OverlapPolicy = 'keep-higher';
  private repo = '';
  private branch = 'main';
  private path = 'agentdeck/heatmap.svg';
  private publishError = '';
  private lastPreviewId: string | undefined;
  private cachedPreviewEncoding: { content: string; bytes: number; svgDataUri?: string } | undefined;

  constructor(
    private readonly send: (action: ExportAction) => void,
    private readonly store = new AnalyticsViewStore(),
  ) { super(); }

  override supports(): boolean {
    return true;
  }

  override reset(): void {
    this.store.clearExportPreview();
    this.store.clearImportPreview();
    this.publishError = '';
    this.lastPreviewId = undefined;
    this.cachedPreviewEncoding = undefined;
  }

  setPreview(preview: ExportPreviewState): void {
    this.store.setExportPreview(preview);
    this.publishError = '';
    this.lastPreviewId = preview.previewId;
  }

  setImportPreview(preview: ReconciliationPreview): void {
    this.store.setImportPreview(preview);
  }

  render(_timeline: AnalyticsTimeline, _format: UsageFormat, update: () => void,
    snapshot: ProviderAnalyticsSnapshot, preferences: AnalyticsPreferences): HTMLElement[] {
    const previewId = this.store.exportPreview?.previewId;
    if (previewId !== this.lastPreviewId) {
      this.publishError = '';
      this.lastPreviewId = previewId;
    }
    const workspace = keyed(document.createElement('div'), 'export-workspace');
    workspace.className = 'export-workspace';
    workspace.append(
      this.controlsCard(snapshot.provider, preferences, update),
      this.previewCard(),
    );
    return [workspace, this.portableBackupCard(update)];
  }

  private selectedProject = '';

  portableBackupCard(update: () => void): HTMLElement {
    const card = keyed(analyticsCard('Portable Backups & Matrix Import'), 'export-portable-backup');
    card.append(textNode('p', 'Review unmatched owners and missing account evidence before importing. Project exports include only usage linked to your accounts.'));
    const actions = document.createElement('div');
    actions.className = 'analytics-actions export-actions';
    const exportBtn = textNode('button', 'Export Overall Backup…');
    exportBtn.type = 'button';
    exportBtn.dataset.focusId = 'export-portable-overall';
    exportBtn.onclick = () => this.send({ type: 'analytics:exportBackup', scope: 'overall' });
    const importBtn = textNode('button', 'Import Backup (Matrix Preview)…');
    importBtn.type = 'button';
    importBtn.dataset.focusId = 'export-portable-import';
    importBtn.onclick = () => this.send({ type: 'analytics:previewImportBackup' });
    const list = textNode('button', 'Load projects');
    list.type = 'button';
    list.onclick = () => this.send({ type: 'analytics:listProjects' });
    actions.append(exportBtn, importBtn, list);
    card.append(actions);
    const projects = this.store.crossProjects.filter(project => project.projectKey !== 'unattributed');
    const chosen = projects.find(project => project.projectKey === this.selectedProject) ?? projects[0];
    if (!chosen && this.store.projectsLoaded) card.append(textNode('p', 'No eligible projects in loaded usage.'));
    if (chosen) {
      const { projectKey, ledgerEnabled } = chosen;
      card.append(analyticsPicker('Project', 'portable-project',
        projects.map(project => [project.projectKey, project.label + ' · ' + project.projectKey.slice(-6)] as const),
        projectKey, key => { this.selectedProject = key; update(); }));
      const controls = document.createElement('div');
      controls.className = 'analytics-actions';
      const backup = textNode('button', 'Export project…');
      backup.onclick = () => this.send({ type: 'analytics:exportBackup', scope: 'project', projectKey });
      const toggle = textNode('button', ledgerEnabled ? 'Disable ledger' : 'Enable ledger');
      toggle.onclick = () => this.send({ type: 'analytics:setProjectLedger', projectKey, enabled: !ledgerEnabled });
      const sync = textNode('button', 'Sync .agentdeck/usage.json');
      sync.disabled = !ledgerEnabled;
      sync.onclick = () => this.send({ type: 'analytics:syncProjectLedger', projectKey });
      controls.append(backup, toggle, sync);
      card.append(textNode('p', 'Sync writes owned usage to this repository and preserves other contributors’ entries.'), controls);
    }

    const importPreview = this.store.importPreview;
    if (importPreview) {
      const p = importPreview;
      if (this.importSeal !== p.importSealId) {
        this.importSeal = p.importSealId;
        this.overlapPolicy = 'keep-higher';
      }
      card.append(textNode('p', `Matrix Preview (#${p.importSealId.slice(0, 8)}): +${p.addedCells} added · ${p.updatedCells} updated · ${p.skippedDuplicates} duplicates skipped · ${p.skippedForeignAccountCells} foreign or unmatched owners skipped · ${p.skippedUnattributedCells ?? 0} missing ownership evidence · ${p.ambiguousOverlaps} ambiguous`));
      if (p.ambiguousOverlaps > 0) {
        card.append(analyticsPicker('Overlap policy', 'export-overlap-policy',
          [['keep-higher', 'Keep higher (default)'], ['combine', 'Combine distinct origins']] as const,
          this.overlapPolicy, value => {
            this.overlapPolicy = value === 'combine' ? 'combine' : 'keep-higher';
            update();
          }));
      }
      const commit = textNode('button', 'Confirm Matrix Import');
      commit.type = 'button';
      commit.dataset.focusId = 'export-portable-commit';
      commit.onclick = () => {
        this.send({ type: 'analytics:commitImportBackup', importSealId: p.importSealId, overlapPolicy: this.overlapPolicy });
        this.store.clearImportPreview();
        update();
      };
      const cancel = textNode('button', 'Cancel import');
      cancel.onclick = () => {
        this.send({ type: 'analytics:cancelImport' });
        this.store.clearImportPreview();
        update();
      };
      card.append(commit, cancel);
    }
    return card;
  }

  private controlsCard(provider: Provider, preferences: AnalyticsPreferences, update: () => void): HTMLElement {
    const card = keyed(analyticsCard('Preview-first export'), 'export-controls');
    card.append(textNode('p', 'Previews render locally with zero network calls. Save and GitHub Publish use the exact sealed preview bytes.'));

    const scopeChoices: readonly (readonly ['compare' | 'provider', string])[] = [
      ['compare', 'All indexed providers (Compare)'],
      ['provider', `${PROVIDER_CATALOG[provider].name} only`],
    ];

    const grid = document.createElement('div');
    grid.className = 'export-controls-grid';
    grid.append(
      analyticsPicker('Scope', 'export-scope', scopeChoices, this.scope, value => {
        this.scope = value === 'provider' ? 'provider' : 'compare';
        this.store.clearExportPreview();
        update();
      }),
      analyticsPicker('Artifact', 'export-kind', kindChoices, this.kind, value => {
        const matched = kindChoices.find(([id]) => id === value)?.[0];
        if (!matched) return;
        this.kind = matched;
        if (matched === 'summary-table' && this.format === 'svg') this.format = 'md';
        if (matched !== 'summary-table' && this.format !== 'svg') this.format = 'svg';
        this.store.clearExportPreview();
        update();
      }),
      analyticsPicker('Format', 'export-format', formatChoices, this.format, value => {
        const matched = formatChoices.find(([id]) => id === value)?.[0];
        if (!matched) return;
        this.format = matched;
        if (matched !== 'svg') this.kind = 'summary-table';
        else if (this.kind === 'summary-table') this.kind = 'activity-heatmap';
        this.store.clearExportPreview();
        update();
      }),
      analyticsPicker('Period', 'export-period', periodChoices, this.period, value => {
        const matched = periodChoices.find(([id]) => id === value)?.[0];
        if (!matched) return;
        this.period = matched;
        this.store.clearExportPreview();
        update();
      }),
    );

    if (this.format === 'svg') {
      if (this.kind !== 'share-card') grid.append(
        analyticsPicker('Range', 'export-range', rangeChoices, String(this.rangeDays), value => {
          this.rangeDays = value === '30' ? 30 : value === '365' ? 365 : 90;
          this.store.clearExportPreview();
          update();
        }),
        analyticsPicker('Scale', 'export-scale', scaleChoices, this.scale, value => {
          this.scale = value === 'linear' || value === 'log' ? value : 'quantile';
          this.store.clearExportPreview();
          update();
        }),
        analyticsPicker('Palette', 'export-palette', paletteChoices, this.palette, value => {
          this.palette = value === 'amber' ? 'amber' : value === 'violet' ? 'violet' : 'ocean';
          this.store.clearExportPreview();
          update();
        }),
      );
      grid.append(
        analyticsPicker('Theme', 'export-theme', themeChoices, this.theme, value => {
          this.theme = value === 'light' ? 'light' : 'dark';
          this.store.clearExportPreview();
          update();
        }),
      );
    }
    if (this.kind === 'share-card') {
      for (const [section, title] of [['tokens', 'Tokens'], ['cost', 'API-equivalent cost'], ['coverage', 'Pricing coverage']] as const) {
        const label = textNode('label', title);
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.dataset.focusId = 'export-section-' + section;
        box.checked = this.sections.has(section);
        box.onchange = event => {
          if (!(event.currentTarget instanceof HTMLInputElement)) return;
          if (event.currentTarget.checked) this.sections.add(section);
          else this.sections.delete(section);
          this.store.clearExportPreview();
          update();
        };
        label.prepend(box);
        grid.append(label);
      }
      if (!this.sections.size) grid.append(textNode('p', 'Select at least one section.'));
    }
    card.append(grid);

    const actions = document.createElement('div');
    actions.className = 'analytics-actions export-actions';

    const generate = textNode('button', 'Generate Preview');
    generate.disabled = this.kind === 'share-card' && !this.sections.size;
    generate.type = 'button';
    generate.dataset.focusId = 'export-generate';
    generate.onclick = () => {
      const previewKind = this.format === 'md' ? 'markdown' : this.format === 'csv' ? 'csv' : this.format === 'json' ? 'json'
        : (this.kind === 'summary-table' ? 'activity-heatmap' : this.kind);
      this.send({
        type: 'analytics:previewExport', requestId: ++this.store.exportRequestId,
        kind: previewKind,
        options: {
          provider: this.scope === 'compare' ? 'compare' : provider,
          period: this.period,
          kind: this.kind,
          format: this.format,
          rangeDays: this.rangeDays,
          scale: this.scale,
          ...(this.kind === 'share-card' && { sections: [...this.sections] }),
          palette: this.palette,
          theme: this.theme,
          timeZone: preferences.timeZone,
          currency: preferences.displayCurrency,
          costDecimals: preferences.costDecimals,
        },
      });
    };

    const save = textNode('button', 'Save to File…');
    save.type = 'button';
    save.dataset.focusId = 'export-save';
    save.disabled = !this.store.exportPreview;
    save.onclick = () => {
      const preview = this.store.exportPreview;
      if (!preview) return;
      this.send({ type: 'analytics:saveExport', previewId: preview.previewId });
    };

    actions.append(generate, save);
    card.append(actions);
    card.append(this.githubPublishSection(update));
    return card;
  }

  private githubPublishSection(update: () => void): HTMLElement {
    const details = keyed(document.createElement('details'), 'export-github-details');
    details.className = 'export-github';
    details.append(
      textNode('summary', 'Publish to GitHub… (optional, public repositories only)'),
      textNode('p', 'Uses VS Code GitHub sign-in with public_repo scope only. Private repositories are refused, and a native confirmation dialog shows the exact target before upload.'),
    );

    const form = document.createElement('div');
    form.className = 'export-github-form';
    form.append(
      textField('Repository (owner/repo)', 'export-gh-repo', this.repo, 'octocat/profile', value => { this.repo = value; }),
      textField('Branch', 'export-gh-branch', this.branch, 'main', value => { this.branch = value; }),
      textField('File path', 'export-gh-path', this.path, 'agentdeck/heatmap.svg', value => { this.path = value; }),
    );
    details.append(form);

    if (this.publishError) {
      const error = textNode('p', this.publishError);
      error.className = 'settings-error';
      error.setAttribute('role', 'alert');
      details.append(error);
    }

    const publish = textNode('button', 'Publish Sealed Preview…');
    publish.type = 'button';
    publish.dataset.focusId = 'export-github-publish';
    publish.disabled = !this.store.exportPreview;
    publish.onclick = () => {
      const preview = this.store.exportPreview;
      if (!preview) return;
      const repo = this.repo.trim();
      const branch = this.branch.trim();
      const path = this.path.trim();
      const repoParts = repo.split('/');
      const [owner, repoName] = repoParts;
      const pathSegments = path.split('/');
      if (repoParts.length !== 2 || !owner || !repoName ||
          owner === '.' || owner === '..' || repoName === '.' || repoName === '..' ||
          !/^[A-Za-z0-9._-]+$/.test(owner) || !/^[A-Za-z0-9._-]+$/.test(repoName) ||
          !branch || /[\s\0]/.test(branch) || branch.includes('..') ||
          !path || path.includes('\\') || pathSegments.some(segment => !segment || segment === '.' || segment === '..')) {
        this.publishError = 'Enter a valid owner/repo, branch, and relative file path.';
        update();
        return;
      }
      this.publishError = '';
      this.send({ type: 'analytics:publishGitHub', previewId: preview.previewId, owner, repo: repoName, branch, path });
    };
    details.append(publish);
    return details;
  }

  private previewCard(): HTMLElement {
    const card = keyed(analyticsCard('Sealed preview'), 'export-preview');
    const preview = this.store.exportPreview;
    if (!preview) {
      card.append(textNode('p', 'Select export options and click Generate Preview. No files are written and no network requests are made.'));
      return card;
    }

    const isSvg = preview.format.startsWith('svg-');
    let encoded = this.cachedPreviewEncoding;
    if (!encoded || encoded.content !== preview.content) {
      encoded = { content: preview.content, bytes: utf8ByteLength(preview.content) };
      this.cachedPreviewEncoding = encoded;
    }
    if (isSvg && encoded.svgDataUri === undefined) {
      encoded.svgDataUri = `data:image/svg+xml;base64,${utf8ToBase64(preview.content)}`;
    }
    const meta = document.createElement('p');
    meta.className = 'export-preview-meta';
    meta.textContent = `Format: ${preview.format} · Sealed #${preview.previewId.slice(0, 8)} · ${encoded.bytes.toLocaleString()} bytes · Zero network`;
    card.append(meta);

    if (isSvg) {
      const frame = document.createElement('div');
      frame.className = 'export-svg-frame';
      const img = document.createElement('img');
      img.className = 'export-svg-preview';
      img.alt = `Sealed ${preview.format} preview`;
      img.src = encoded.svgDataUri!;
      frame.append(img);
      card.append(frame);
    } else {
      const pre = document.createElement('pre');
      pre.className = 'export-text-preview';
      pre.textContent = preview.content;
      card.append(pre);
    }
    return card;
  }
}

function textField(label: string, focusId: string, value: string, placeholder: string, onChange: (value: string) => void): HTMLLabelElement {
  const wrap = textNode('label', label);
  const input = document.createElement('input');
  input.type = 'text';
  input.dataset.focusId = focusId;
  input.value = value;
  input.placeholder = placeholder;
  // Patched handlers run on the retained control, not on this detached template.
  input.oninput = event => {
    if (event.currentTarget instanceof HTMLInputElement) onChange(event.currentTarget.value);
  };
  wrap.append(input);
  return wrap;
}
