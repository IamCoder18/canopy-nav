/**
 * Settings → Pack servers: manage the configured build servers.
 *
 * This panel is deliberately *only* configuration now — adding, editing,
 * re-checking and removing servers, and choosing the default. Uploading
 * extracts and installing builds moved to the import flow (Create a pack /
 * Import a pack), where the driver actually performs those tasks; keeping a
 * second copy of the upload UI here is how two upload UIs drift apart.
 *
 * The wizard these screens share — address proven reachable before the key is
 * even asked for, then the key proven valid — lives in `PackSetup` and is the
 * same one the first run sees.
 */

import { PackServerList } from './PackSetup';
import { usePackServers } from './packservers';

export default function PackServiceSettings() {
  const { servers, activeId, setList } = usePackServers();
  return (
    <PackServerList
      servers={servers}
      activeId={activeId}
      onChange={setList}
      intro={
        <p>
          Self-hosted build services that turn <code>.osm.pbf</code> extracts
          into map packs. Keys stay on this device. Builds are created and
          installed from the Import screen — Create a pack and Import a pack.
        </p>
      }
    />
  );
}
