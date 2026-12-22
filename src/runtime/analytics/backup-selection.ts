import { portableProjectKeyPattern, type PortableBucketFallback, type PortableUsageEntry } from '../../shared/analytics-portable';
import { RuntimeError } from '../files';
import type { ImportedStoreState } from './portable-archive';
import type { PortableProjectIdentity } from './project-identity';

export class BackupSelection {
  readonly entries: PortableUsageEntry[];
  readonly bucketFallbacks: PortableBucketFallback[];

  constructor(live: readonly PortableUsageEntry[], imported: ImportedStoreState, owners: ReadonlySet<string>,
    scope: 'overall' | 'project') {
    // Imported history can outlive a saved login. Check ownership again on export.
    const eligible = (entry: PortableBucketFallback) => entry.ownerAccountKey === 'unattributed'
      ? scope === 'overall' : owners.has(entry.ownerAccountKey);
    this.entries = [...live.filter(eligible), ...imported.entries.filter(eligible)];
    this.bucketFallbacks = imported.bucketFallbacks.filter(eligible);
  }

  project(projectKey: string | undefined): PortableProjectIdentity {
    if (!projectKey || !portableProjectKeyPattern.test(projectKey)) throw new RuntimeError('Choose a valid project to export.');
    const match = this.entries.find(row => row.projectKey === projectKey) ??
      this.bucketFallbacks.find(row => row.projectKey === projectKey);
    if (!match) throw new RuntimeError('No eligible usage was found for this project. Refresh and select a current project.');
    return { projectKey, label: match.projectLabel };
  }

  projectByNameOrKey(selector: string): PortableProjectIdentity {
    if (portableProjectKeyPattern.test(selector)) return this.project(selector);
    const label = selector.trim().toLowerCase();
    const keys = new Set<string>();
    for (const records of [this.entries, this.bucketFallbacks]) {
      for (const record of records) {
        if (record.projectLabel.toLowerCase() === label) keys.add(record.projectKey);
      }
    }
    if (keys.size > 1) throw new RuntimeError('Multiple projects share this name. Specify the project key or directory.');
    return this.project(keys.values().next().value);
  }
}
