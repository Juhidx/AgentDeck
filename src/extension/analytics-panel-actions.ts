import * as vscode from 'vscode';
import { writeAtomically } from '../runtime/files';
import { evaluateMilestones, renderMilestoneBadgeSvg } from '../shared/analytics-milestones';
import { AdviceSamples } from '../runtime/analytics/advice-samples';
import type { AdviceFeedbackStore, AdviceOrchestrator, ByokSecretProvider } from '../runtime/analytics/advice';
import { BackupSelection } from '../runtime/analytics/backup-selection';
import type { SvgArtifactExporter } from '../runtime/analytics/exporter';
import type { UsageInsightEngine } from '../runtime/analytics/insights';
import type { MilestoneEvaluator } from '../runtime/analytics/milestones';
import type { AnalyticsArchiveStore } from '../runtime/analytics/portable-archive';
import { PortableUsageExtractor } from '../runtime/analytics/portable-extractor';
import { CrossProviderProjectAggregator } from '../runtime/analytics/project-aggregator';
import {
  GitProjectResolver,
  type AccountOwnershipResolver,
  type AccountOwnershipState,
} from '../runtime/analytics/project-identity';
import type { AnalyticsPreferences, ExportOptions, ProviderAnalyticsSnapshot } from '../shared/analytics';
import type { AdviceFeedbackVerdict } from '../shared/analytics-insights';
import type { AnalyticsPortableBundleV1, OverlapPolicy, PortableUsageEntry } from '../shared/analytics-portable';
import type { ImplementedAnalyticsTab } from '../shared/analytics-rpc';
import type { Provider } from '../shared/providers';
import type { AnalyticsExtensionToWebview } from '../shared/rpc';
import type { AnalyticsEvidenceSession } from './analytics-evidence-loader';
import type { GitHubHeatmapPublisher } from './github-publish';

export interface AnalyticsSessionContext {
  readonly provider: Provider | 'compare';
  readonly accountId: string;
  readonly accounts: AnalyticsEvidenceSession['accounts'];
  readonly tab: ImplementedAnalyticsTab;
  readonly ready: boolean;
  readonly revision: number;
  readonly pricingRevision: number;
  readonly preferences: AnalyticsPreferences;
}

export interface AnalyticsPanelActionHost<TSession extends AnalyticsSessionContext = AnalyticsSessionContext> {
  isEnabled(): boolean;
  currentSession(): TSession | undefined;
  isVisible(session: TSession): boolean;
  post(session: TSession, message: AnalyticsExtensionToWebview): void;
  snapshot(session: TSession, provider: Provider): ProviderAnalyticsSnapshot | undefined;
  collectLoadedSnapshots(session: TSession): ProviderAnalyticsSnapshot[];
  collectSnapshotsWithHydration(session: TSession | undefined): Promise<ProviderAnalyticsSnapshot[]>;
  collectLiveSnapshots?(session: TSession): ProviderAnalyticsSnapshot[];
  collectLiveSnapshotsWithHydration?(session: TSession | undefined): Promise<ProviderAnalyticsSnapshot[]>;
  onImportedChanged?(session: TSession | undefined): void;
  showExportTab(session: TSession): void;
  loadInventory(session: TSession): void;
}

/**
 * Handles BYOK API key management, advice payload previews, sealed sends,
 * and advice effectiveness feedback for `AnalyticsPanel`.
 */
export class AnalyticsAdviceController<TSession extends AnalyticsSessionContext = AnalyticsSessionContext> {
  private pending: AbortController | undefined;

  constructor(
    private readonly host: AnalyticsPanelActionHost<TSession>,
    private readonly secrets: ByokSecretProvider,
    private readonly advice: AdviceOrchestrator,
    private readonly adviceFeedback: AdviceFeedbackStore,
    private readonly insights: UsageInsightEngine,
    private readonly samples: Pick<AdviceSamples, 'read'> = new AdviceSamples(),
  ) {}

  invalidateConsent(): void {
    this.pending?.abort();
    this.pending = undefined;
    this.advice.invalidateConsent();
  }

  configureByokKey(session: TSession): void {
    void Promise.resolve(vscode.window.showInputBox({
      password: true,
      ignoreFocusOut: true,
      prompt: 'Enter BYOK API key (stored exclusively in VS Code SecretStorage; never written to ~/.agentdeck/analytics/)',
      placeHolder: 'sk-...',
    })).then(async value => {
      if (value === undefined || !this.host.isVisible(session)) return;
      const trimmed = value.trim();
      if (!trimmed) {
        await this.secrets.delete();
        this.advice.invalidateConsent();
        this.host.post(session, { type: 'analytics:feedback', scope: 'advice', level: 'info', message: 'BYOK API key cleared.' });
      } else {
        await this.secrets.set(trimmed);
        this.advice.invalidateConsent();
        this.host.post(session, { type: 'analytics:feedback', scope: 'advice', level: 'info', message: 'BYOK API key saved in VS Code SecretStorage.' });
      }
      this.loadState(session);
    }, () => {
      if (this.host.isVisible(session)) {
        this.host.post(session, { type: 'analytics:feedback', scope: 'advice', level: 'warn', message: 'Could not update BYOK API key.' });
      }
    });
  }

  loadState(session: TSession): void {
    if (!session.ready || !this.host.isVisible(session)) return;
    void Promise.all([this.advice.hasApiKey(), this.adviceFeedback.summary()]).then(([hasApiKey, feedback]) => {
      if (this.host.isVisible(session)) {
        this.host.post(session, { type: 'analytics:adviceState', hasApiKey, feedback });
      }
    }, () => undefined);
  }

  async prepare(
    session: TSession,
    provider: Provider,
    mode: 'advice' | 'optimizer',
    includePromptSamples: boolean,
  ): Promise<void> {
    this.invalidateConsent();
    if (!session.preferences.advice.enabled) return;
    const pending = new AbortController();
    this.pending = pending;
    const { accountId, revision } = session;
    const current = () => session.accountId === accountId && !pending.signal.aborted && this.host.isVisible(session) && session.provider === provider &&
      session.tab === 'insights' && session.revision === revision;
    const snapshot = this.host.snapshot(session, provider);
    if (!snapshot) {
      this.host.post(session, {
        type: 'analytics:feedback',
        scope: 'advice',
        level: 'warn',
        message: 'Wait for analytics data to load before previewing a BYOK request.',
      });
      return;
    }
    try {
      const report = this.insights.analyze(snapshot, {
        period: '30d',
        timeZone: session.preferences.timeZone,
        preferences: session.preferences,
      });
      let promptSamples: string[] = [];
      if (includePromptSamples) {
        const selected = accountId && accountId !== 'all';
        const owner = selected ? Object.values(session.accounts).flat()
          .find(row => row.provider === provider && row.accountId === accountId)?.portableOwner : undefined;
        if (!selected || owner) {
          promptSamples = await this.samples.read(snapshot, pending.signal, owner).catch(() => []);
        }
      }
      if (!current()) return;
      if (includePromptSamples && !promptSamples.length) {
        this.host.post(session, { type: 'analytics:feedback', scope: 'advice', level: 'warn',
          message: 'No eligible prompt samples are available. Turn off samples to preview aggregates only.' });
        return;
      }
      const preview = this.advice.prepare({
        provider, mode, includePromptSamples, promptSamples, report, preferences: session.preferences, sourceRevision: session.revision,
      });
      this.host.post(session, { type: 'analytics:advicePreview', ...preview });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not prepare BYOK advice preview.';
      this.host.post(session, { type: 'analytics:feedback', scope: 'advice', level: 'warn', message });
    }
  }

  send(session: TSession, sealId: string): void {
    const { accountId, revision, provider } = session;
    const current = () => session.accountId === accountId && session.provider === provider &&
      this.host.isVisible(session) && session.revision === revision && session.tab === 'insights';
    void this.advice.send(sealId, session.preferences, revision, current).then(result => {
      if (!this.host.isVisible(session)) return;
      this.host.post(session, { type: 'analytics:adviceResult', ...result });
      if (result.status === 'ok') {
        this.host.post(session, {
          type: 'analytics:feedback',
          scope: 'advice',
          level: 'info',
          message: `Received ${result.recommendations?.length ?? 0} BYOK recommendations.`,
        });
      }
    }, () => {
      if (!this.host.isVisible(session)) return;
      this.host.post(session, {
        type: 'analytics:feedback',
        scope: 'advice',
        level: 'warn',
        message: 'BYOK advice request failed.',
      });
    });
  }

  recordFeedback(session: TSession, adviceId: string, verdict: AdviceFeedbackVerdict, snoozeDays?: number): void {
    if (session.provider === 'compare') return;
    const snapshot = this.host.snapshot(session, session.provider);
    const report = snapshot ? this.insights.analyze(snapshot, { period: '30d', timeZone: session.preferences.timeZone }) : undefined;
    void this.adviceFeedback.record({
      adviceId,
      provider: session.provider,
      category: 'workflow',
      verdict,
      ...(snoozeDays !== undefined && { snoozeDays }),
      ...(report?.claudeEfficiency && {
        baselineCostPerTurn: report.claudeEfficiency.costPerMessageUsd,
        baselineCacheHitRatio: report.claudeEfficiency.cacheHitRatio,
      }),
    }).then(async feedback => {
      if (!this.host.isVisible(session)) return;
      const hasApiKey = await this.advice.hasApiKey();
      if (!this.host.isVisible(session)) return;
      this.host.post(session, { type: 'analytics:adviceState', hasApiKey, feedback });
      this.host.post(session, { type: 'analytics:feedback', scope: 'advice', level: 'info', message: 'Recorded advice feedback.' });
    }, () => undefined);
  }
}

/**
 * Handles sealed export previews/saves, GitHub publishing, portable backup
 * export/import reconciliation, cross-provider project aggregation, and milestones.
 */
export class AnalyticsExportArchiveController<TSession extends AnalyticsSessionContext = AnalyticsSessionContext> {
  private previewGeneration = 0;
  private readonly portableExtractor = new PortableUsageExtractor();
  private readonly crossProjects = new CrossProviderProjectAggregator();
  private readonly workspaceProjectPaths = new Map<string, string>();
  private readonly manualProjectPaths = new Map<string, string>();
  private readonly workspaceRoots: () => readonly string[];
  private readonly gitProjects: GitProjectResolver;

  constructor(
    private readonly host: AnalyticsPanelActionHost<TSession>,
    private readonly exporter: SvgArtifactExporter,
    private readonly milestones: MilestoneEvaluator,
    private readonly githubPublisher: GitHubHeatmapPublisher,
    private readonly archiveStore: AnalyticsArchiveStore,
    private readonly ownership: Pick<AccountOwnershipResolver, 'resolveMyAccountKeys'> & Partial<Pick<AccountOwnershipResolver, 'resolveOwnership'>>,
    workspaceRoots?: () => readonly string[],
    gitProjects?: GitProjectResolver,
  ) {
    this.workspaceRoots = workspaceRoots ?? (() => (vscode.workspace?.workspaceFolders ?? [])
      .filter(folder => folder.uri.scheme === 'file')
      .map(folder => folder.uri.fsPath));
    this.gitProjects = gitProjects ?? new GitProjectResolver();
  }

  clearPendingSeals(): void {
    this.archiveStore.clearPendingSeals();
    this.previewGeneration++;
    this.exporter.clearPreviews?.();
  }

  async previewExport(session: TSession, options: ExportOptions, requestId?: number): Promise<void> {
    const generation = ++this.previewGeneration;
    const snapshots = this.host.collectLoadedSnapshots(session);
    const input = {
      snapshots,
      options,
      preferences: session.preferences,
      dataRevision: session.revision,
      pricingRevision: session.pricingRevision,
    };
    const current = () => this.host.isVisible(session) && generation === this.previewGeneration &&
      session.revision === input.dataRevision && session.pricingRevision === input.pricingRevision;
    let sealed;
    try {
      sealed = options.kind === 'amount-heatmap'
        ? await this.exporter.previewWithLocalPrices(input) : this.exporter.preview(input);
    } catch {
      if (current()) this.host.post(session, { type: 'analytics:feedback', scope: 'export', level: 'warn',
        message: 'Could not prepare this export. Check the local pricing catalog and try again.' });
      return;
    }
    if (!current()) return;
    this.host.post(session, {
      type: 'analytics:exportPreview', ...(requestId !== undefined && { requestId }),
      previewId: sealed.previewId,
      format: sealed.format,
      content: sealed.content,
      dataRevision: sealed.dataRevision,
      pricingRevision: sealed.pricingRevision,
    });
  }

  saveExport(session: TSession, previewId: string): void {
    const sealed = this.exporter.getSealed(previewId, session.revision, session.pricingRevision);
    if (!sealed) {
      this.host.post(session, {
        type: 'analytics:feedback',
        scope: 'export',
        level: 'warn',
        message: 'Export preview is stale because analytics data or pricing changed. Generate a fresh preview before saving.',
      });
      return;
    }
    const ext = sealed.suggestedFileName.split('.').pop() ?? 'svg';
    void Promise.resolve(vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(sealed.suggestedFileName),
      filters: { [ext.toUpperCase()]: [ext] },
    })).then(async uri => {
      if (!uri || !this.host.isVisible(session)) return;
      try {
        const result = await this.exporter.save(previewId, uri.fsPath, session.revision, session.pricingRevision);
        if (!this.host.isVisible(session)) return;
        this.host.post(session, {
          type: 'analytics:feedback',
          scope: 'export',
          level: 'info',
          message: `Saved ${result.bytesWritten.toLocaleString()} bytes (${result.format}).`,
        });
      } catch (error) {
        if (!this.host.isVisible(session)) return;
        const message = error instanceof Error ? error.message : 'Could not save the export file.';
        this.host.post(session, { type: 'analytics:feedback', scope: 'export', level: 'warn', message });
      }
    }, () => {
      if (!this.host.isVisible(session)) return;
      this.host.post(session, { type: 'analytics:feedback', scope: 'export', level: 'warn',
        message: 'Could not open save dialog for export.' });
    });
  }

  publishGitHub(session: TSession, previewId: string, repo: string, branch: string, path: string): void {
    const sealed = this.exporter.getSealed(previewId, session.revision, session.pricingRevision);
    if (!sealed) {
      this.host.post(session, {
        type: 'analytics:feedback',
        scope: 'export',
        level: 'warn',
        message: 'Export preview is stale. Generate a fresh preview before publishing to GitHub.',
      });
      return;
    }
    void this.githubPublisher.publish(sealed, { repo, branch, path }, {
      beforeUpload: () => this.host.isVisible(session) &&
        Boolean(this.exporter.getSealed(previewId, session.revision, session.pricingRevision)),
    }).then(result => {
      if (!this.host.isVisible(session)) return;
      this.host.post(session, {
        type: 'analytics:feedback',
        scope: 'export',
        level: result.status === 'published' ? 'info' : 'warn',
        message: result.message,
      });
    }, () => {
      if (!this.host.isVisible(session)) return;
      this.host.post(session, {
        type: 'analytics:feedback',
        scope: 'export',
        level: 'warn',
        message: 'GitHub publish failed unexpectedly.',
      });
    });
  }

  async exportPortableBackup(scope: 'overall' | 'project' = 'overall', projectKey?: string): Promise<void> {
    if (!this.host.isEnabled()) return;
    const session = this.host.currentSession();
    try {
      if (scope !== 'overall' && scope !== 'project') return;
      if (scope === 'overall' && projectKey !== undefined) return;
      if (scope === 'project' && !projectKey) return;
      const origin = await this.archiveStore.originId();
      const { myAccountKeys, activeAccountKeys } = await this.readOwnership();
      const liveEntries = await this.collectPortableEntriesWithHydration(session, origin, myAccountKeys, activeAccountKeys);
      const imported = await this.archiveStore.loadImported();
      const selection = new BackupSelection(liveEntries, imported, myAccountKeys, scope);
      const project = scope === 'project' ? selection.project(projectKey) : undefined;
      if (!this.host.isEnabled() || (session && this.host.currentSession() !== session)) return;
      const uri = await vscode.window.showSaveDialog({
        defaultUri: vscode.Uri.file(`agentdeck-analytics-${scope}-backup.json`),
        filters: { JSON: ['json'] },
      });
      if (!uri || !this.host.isEnabled() || (session && this.host.currentSession() !== session)) return;
      const current = await this.readOwnership();
      if (!this.host.isEnabled() || (session && this.host.currentSession() !== session)) return;
      if (myAccountKeys.size !== current.myAccountKeys.size || [...myAccountKeys].some(key => !current.myAccountKeys.has(key)) ||
          activeAccountKeys.size !== current.activeAccountKeys.size ||
          [...activeAccountKeys].some(([provider, key]) => current.activeAccountKeys.get(provider) !== key)) {
        throw new Error('Saved accounts changed. Review your selection and export again.');
      }
      const result = project
        ? await this.archiveStore.exportProject(project, selection.entries, uri.fsPath, selection.bucketFallbacks)
        : await this.archiveStore.exportOverall(selection.entries, uri.fsPath, selection.bucketFallbacks);
      const message = `Exported ${result.bundle.entries.length} portable analytics entries (${result.bytesWritten.toLocaleString()} bytes).`;
      if (session && this.host.isVisible(session)) {
        this.host.post(session, { type: 'analytics:feedback', scope: 'export', level: 'info', message });
      } else {
        void vscode.window.showInformationMessage(message);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not export portable analytics backup.';
      if (session && this.host.isVisible(session)) {
        this.host.post(session, { type: 'analytics:feedback', scope: 'export', level: 'warn', message });
      } else {
        void vscode.window.showWarningMessage(message);
      }
    }
  }

  cancelImport(): void {
    this.archiveStore.clearPendingSeals();
  }

  async importPortableBackup(): Promise<void> {
    if (!this.host.isEnabled()) return;
    const uris = await vscode.window.showOpenDialog({
      canSelectMany: false,
      filters: { JSON: ['json'] },
      openLabel: 'Preview Portable Backup',
    });
    const target = uris?.[0];
    if (!target) return;
    const session = this.host.currentSession();
    try {
      const bundle = await this.archiveStore.readBundleFile(target.fsPath);
      const { myAccountKeys, activeAccountKeys } = await this.readOwnership();
      const origin = await this.archiveStore.originId();
      const liveEntries = await this.collectPortableEntriesWithHydration(session, origin, myAccountKeys, activeAccountKeys);
      const preview = await this.archiveStore.previewImport(bundle, myAccountKeys, liveEntries);
      if (session && this.host.isVisible(session)) {
        this.host.showExportTab(session);
        this.host.post(session, { type: 'analytics:importPreview', preview });
        return;
      }
      const confirm = 'Import Backup';
      const choice = await vscode.window.showWarningMessage(
        `Import portable backup? +${preview.addedCells} added, ${preview.updatedCells} updated, ${preview.skippedDuplicates} duplicates skipped, ${preview.skippedForeignAccountCells} foreign or unmatched owners skipped, ${preview.skippedUnattributedCells ?? 0} missing ownership evidence.`,
        { modal: true },
        confirm,
      );
      if (choice !== confirm) return;
      await this.archiveStore.commitImport(preview.importSealId, 'keep-higher', async () => (await this.readOwnership()).myAccountKeys);
      this.host.onImportedChanged?.(this.host.currentSession());
      void vscode.window.showInformationMessage(`Imported ${preview.addedCells} new and ${preview.updatedCells} updated analytics entries.`);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not preview portable analytics backup.';
      if (session && this.host.isVisible(session)) {
        this.host.post(session, { type: 'analytics:feedback', scope: 'export', level: 'warn', message });
      } else {
        void vscode.window.showWarningMessage(message);
      }
    }
  }

  commitImportBackup(session: TSession, importSealId: string, overlapPolicy?: OverlapPolicy): void {
    void this.archiveStore.commitImport(importSealId, overlapPolicy ?? 'keep-higher',
      async () => (await this.readOwnership()).myAccountKeys).then(preview => {
      if (!this.host.isVisible(session)) return;
      this.host.post(session, {
        type: 'analytics:feedback',
        scope: 'export',
        level: 'info',
        message: `Imported portable backup (+${preview.addedCells} added, ${preview.updatedCells} updated, ${preview.skippedDuplicates} duplicates skipped).`,
      });
      this.host.onImportedChanged?.(session);
      if (session.tab === 'settings') this.host.loadInventory(session);
      if (session.provider === 'compare') this.loadCrossProjects(session);
    }, error => {
      if (!this.host.isVisible(session)) return;
      const message = error instanceof Error ? error.message : 'Could not commit portable backup import.';
      this.host.post(session, { type: 'analytics:feedback', scope: 'export', level: 'warn', message });
    });
  }

  async syncProjectLedger(session: TSession, projectKey: string, action: 'confirm' | 'enable' | 'disable' | 'sync' = 'confirm'): Promise<void> {
    if (!this.host.isEnabled() || !this.host.isVisible(session)) return;
    try {
      let repoRoot = this.workspaceProjectPaths.get(projectKey) ?? this.manualProjectPaths.get(projectKey);
      if (!repoRoot) {
        await this.collectWorkspaceLedgers();
        repoRoot = this.workspaceProjectPaths.get(projectKey) ?? this.manualProjectPaths.get(projectKey);
      }
      if (!repoRoot) {
        const picked = await vscode.window.showOpenDialog({
          canSelectFiles: false,
          canSelectFolders: true,
          canSelectMany: false,
          openLabel: 'Select Repository Folder for .agentdeck/usage.json',
        });
        const chosen = picked?.[0]?.fsPath;
        if (!chosen || !this.host.isVisible(session)) return;
        const resolved = await this.gitProjects.resolve(chosen);
        if (resolved.projectKey !== projectKey) {
          this.host.post(session, {
            type: 'analytics:feedback',
            scope: 'export',
            level: 'warn',
            message: `Selected folder resolves to ${resolved.label} (${resolved.projectKey}), not ${projectKey}.`,
          });
          return;
        }
        repoRoot = chosen;
        this.manualProjectPaths.set(projectKey, repoRoot);
        this.workspaceProjectPaths.set(projectKey, repoRoot);
      }

      const resolvedProject = await this.gitProjects.resolve(repoRoot);
      if (resolvedProject.projectKey !== projectKey || !this.host.isVisible(session)) return;
      if (action === 'enable' || action === 'disable') {
        await this.archiveStore.setLedgerEnabled(repoRoot, action === 'enable');
        this.loadCrossProjects(session);
        this.host.post(session, { type: 'analytics:feedback', scope: 'export', level: 'info',
          message: action === 'enable' ? 'Ledger enabled. Sync to write the repository file.' : 'Ledger disabled. Existing files are unchanged.' });
        return;
      }
      const alreadyEnabled = await this.archiveStore.isLedgerEnabled(repoRoot);
      if (!alreadyEnabled && action === 'sync') return;
      if (!alreadyEnabled) {
        const confirm = 'Enable & Sync';
        const choice = await vscode.window.showWarningMessage(
          `Enable opt-in .agentdeck/usage.json ledger for ${resolvedProject.label}?\n\n` +
            'This writes anonymized per-account usage summaries (zero raw paths, emails, prompts, or secrets) ' +
            'into .agentdeck/usage.json and preserves other contributors’ entries verbatim.',
          { modal: true },
          confirm,
        );
        if (choice !== confirm || !this.host.isVisible(session)) return;
        await this.archiveStore.setLedgerEnabled(repoRoot, true);
      }

      const origin = await this.archiveStore.originId();
      const { myAccountKeys, activeAccountKeys } = await this.readOwnership();
      const liveEntries = await this.collectPortableEntriesWithHydration(session, origin, myAccountKeys, activeAccountKeys);
      const imported = await this.archiveStore.loadImported();
      const result = await this.archiveStore.syncProjectLedger(repoRoot, [...liveEntries, ...imported.entries], myAccountKeys);
      if (!this.host.isVisible(session)) return;
      if (result.status === 'disabled') {
        this.host.post(session, {
          type: 'analytics:feedback',
          scope: 'export',
          level: 'warn',
          message: `Portable ledger is disabled for ${resolvedProject.label}.`,
        });
        return;
      }
      this.host.post(session, {
        type: 'analytics:feedback',
        scope: 'export',
        level: 'info',
        message: `Synced ${result.ownedEntries ?? 0} owned entries (preserved ${result.preservedForeignEntries ?? 0} foreign entries) to .agentdeck/usage.json.`,
      });
      this.loadCrossProjects(session);
    } catch (error) {
      if (!this.host.isVisible(session)) return;
      const message = error instanceof Error ? error.message : 'Could not sync .agentdeck/usage.json ledger.';
      this.host.post(session, { type: 'analytics:feedback', scope: 'export', level: 'warn', message });
    }
  }

  private projectRead = 0;

  loadCrossProjects(session: TSession): void {
    const read = ++this.projectRead;
    if (!session.ready || !this.host.isVisible(session)) return;
    void Promise.all([
      this.archiveStore.originId(),
      this.readOwnership(),
      this.archiveStore.loadImported(),
      this.collectWorkspaceLedgers(),
    ]).then(([originId, { myAccountKeys, activeAccountKeys }, imported, { ledgers: projectLedgers, enabled }]) => {
      const current = () => read === this.projectRead && this.host.isVisible(session) &&
        (session.provider === 'compare' || session.tab === 'settings' || session.tab === 'export');
      if (!current()) return;
      const liveEntries = this.collectPortableEntries(session, originId, myAccountKeys, activeAccountKeys);
      const projects = this.crossProjects.aggregate({
        myEntries: [...liveEntries, ...imported.entries],
        myFallbacks: imported.bucketFallbacks,
        myAccountKeys,
        projectLedgers,
      });
      if (enabled) {
        for (const project of projects) project.ledgerEnabled = enabled.has(project.projectKey);
      }
      this.host.post(session, { type: 'analytics:crossProjects', projects });
    }).catch(() => {
      if (read === this.projectRead && this.host.isVisible(session)) {
        this.host.post(session, { type: 'analytics:feedback', scope: 'export', level: 'warn',
          message: 'Could not load projects. Refresh local usage and try again.' });
      }
    });
  }

  async saveBadge(session: TSession, badgeId: string): Promise<void> {
    const { provider, revision, preferences } = session;
    const current = () => this.host.isVisible(session) && session.tab === 'milestones' &&
      session.provider === provider && session.revision === revision && session.preferences === preferences &&
      preferences.enableAchievements;
    if (provider === 'compare' || !current()) return;
    const snapshot = this.host.snapshot(session, provider);
    if (!snapshot) return;
    const badge = evaluateMilestones(snapshot, preferences.timeZone).find(item => item.id === badgeId);
    if (!badge) return;
    try {
      const uri = await vscode.window.showSaveDialog({
        defaultUri: vscode.Uri.file(badge.id.replace(':', '-') + '.svg'), filters: { SVG: ['svg'] },
      });
      if (!uri || !current()) return;
      await writeAtomically(uri.fsPath, renderMilestoneBadgeSvg(badge));
      void vscode.window.showInformationMessage('Saved milestone SVG.');
    } catch {
      void vscode.window.showWarningMessage('Could not save milestone SVG.');
    }
  }

  async syncMilestones(session: TSession): Promise<void> {
    if (!session.preferences.enableAchievements) return;
    for (const snapshot of this.host.collectLoadedSnapshots(session)) {
      await this.milestones.evaluate(snapshot, { enabled: true, timeZone: session.preferences.timeZone }).catch(() => undefined);
    }
    const awards = typeof this.milestones.loadAwards === 'function'
      ? await this.milestones.loadAwards().catch(() => [])
      : [];
    if (!this.host.isVisible(session)) return;
    const earnedDates: Record<string, string> = {};
    for (const award of awards) earnedDates[award.id] = award.earnedAt;
    this.host.post(session, { type: 'analytics:milestones', earnedDates });
  }

  private async readOwnership(): Promise<AccountOwnershipState> {
    if (typeof this.ownership.resolveOwnership === 'function') return this.ownership.resolveOwnership();
    return { myAccountKeys: await this.ownership.resolveMyAccountKeys(), activeAccountKeys: new Map() };
  }

  private async collectWorkspaceLedgers() {
    const enabled = await this.archiveStore.enabledLedgerKeys?.().catch(() => new Set<string>());
    const roots = [...new Set([...this.workspaceRoots(), ...this.manualProjectPaths.values()])];
    const resolvedPaths = new Map<string, string>();
    const ledgers: { bundle: AnalyticsPortableBundleV1; ledgerEnabled: boolean }[] = [];
    for (const folderPath of roots) {
      const identity = await this.gitProjects.resolve(folderPath).catch(() => undefined);
      if (identity) resolvedPaths.set(identity.projectKey, folderPath);
      if (typeof this.archiveStore.readProjectLedger !== 'function') continue;
      const bundle = await this.archiveStore.readProjectLedger(folderPath).catch(() => undefined);
      if (!bundle) continue;
      const ledgerEnabled = enabled && identity ? enabled.has(identity.projectKey)
        : await this.archiveStore.isLedgerEnabled?.(folderPath).catch(() => false) ?? false;
      ledgers.push({ bundle, ledgerEnabled });
    }
    this.workspaceProjectPaths.clear();
    for (const [key, folderPath] of resolvedPaths) this.workspaceProjectPaths.set(key, folderPath);
    for (const [key, folderPath] of this.manualProjectPaths) this.workspaceProjectPaths.set(key, folderPath);
    return { enabled, ledgers };
  }

  private collectPortableEntries(
    session: TSession,
    originId: string,
    myAccountKeys: ReadonlySet<string>,
    activeAccountKeys: ReadonlyMap<Provider, string>,
  ): PortableUsageEntry[] {
    const snapshots = this.host.collectLiveSnapshots
      ? this.host.collectLiveSnapshots(session)
      : this.host.collectLoadedSnapshots(session);
    return this.portableExtractor.extract(snapshots, originId, myAccountKeys, activeAccountKeys);
  }

  private async collectPortableEntriesWithHydration(
    session: TSession | undefined,
    originId: string,
    myAccountKeys: ReadonlySet<string>,
    activeAccountKeys: ReadonlyMap<Provider, string>,
  ): Promise<PortableUsageEntry[]> {
    const snapshots = this.host.collectLiveSnapshotsWithHydration
      ? await this.host.collectLiveSnapshotsWithHydration(session)
      : await this.host.collectSnapshotsWithHydration(session);
    return this.portableExtractor.extract(snapshots, originId, myAccountKeys, activeAccountKeys);
  }
}
