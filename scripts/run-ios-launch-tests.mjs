import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

if (process.platform !== 'darwin') throw new Error('Native iOS launch tests require a Mac with Xcode; browser emulation is not equivalent.');
const family = process.argv[2];
if (!['iphone', 'ipad'].includes(family)) throw new Error('Specify iphone or ipad.');
const output = path.resolve('ios-launch-results', family);
fs.mkdirSync(output, { recursive: true });
const run = (tool, args) => execFileSync(tool, args, { encoding: 'utf8', timeout: 90000 });
const sdk = run('xcrun', ['--sdk', 'iphonesimulator', '--show-sdk-version']).trim();
if (!sdk.startsWith('27.')) throw new Error(`Expected iOS 27 SDK, got ${sdk}.`);
const { runtimes } = JSON.parse(run('xcrun', ['simctl', 'list', 'runtimes', '--json']));
const required = process.env.IOS_SIMULATOR_RUNTIME || '27.2';
const installed = runtimes.filter(r => r.isAvailable && r.identifier.includes('.iOS-') && r.version.startsWith('27.'));
const deviceName = family === 'iphone' ? 'iPhone 17 Pro Max' : 'iPad Pro 13-inch (M5)';
// The runner can have multiple runtimes with the same version (including
// a device-specific one). Never use a different OS or model as a fallback.
const candidates = installed.filter(r => r.version === required);
console.log('Matching simulator runtimes:', candidates.map(r => ({
  id: r.identifier, build: r.buildversion,
  supported: r.supportedDeviceTypes.map(d => d.name).filter(n => n.startsWith('iPad Pro') || n.startsWith('iPhone 17'))
})));
const runtime = candidates.find(r => r.supportedDeviceTypes.some(d => d.name === deviceName));
if (!runtime) throw new Error(`No iOS ${required} runtime for ${deviceName}. Available iOS versions: ${installed.map(r => r.version).join(', ')}`);
const deviceType = runtime.supportedDeviceTypes.find(d => d.name === deviceName);
if (!deviceType) throw new Error(`iOS 27 runtime does not support the required ${deviceName}.`);
// Each hosted run owns a new device, never a simulator with image-baked state.
const udid = run('xcrun', ['simctl', 'create', `Padel CI ${deviceName}`, deviceType.identifier, runtime.identifier]).trim();
const device = { name: deviceName, udid, state: 'Shutdown', deviceTypeIdentifier: deviceType.identifier };
const evidence = { commit: run('git', ['rev-parse', 'HEAD']).trim(), xcode: run('xcodebuild', ['-version']).trim(), sdk, runtime, device,
  image: process.env.ImageVersion, cores: os.cpus().length };
fs.writeFileSync(path.join(output, 'environment.json'), JSON.stringify(evidence, null, 2));
console.log(JSON.stringify({ ...evidence, runtime: { name: runtime.name, version: runtime.version, buildversion: runtime.buildversion } }, null, 2));
// Compile without a running Simulator on the hosted Mac. Run the identical
// Release binaries and UI tests on the fresh device created above.
const common = [
  '-workspace', 'ios/App/App.xcworkspace', '-scheme', 'App', '-configuration', 'Release',
  '-destination', `platform=iOS Simulator,id=${device.udid}`, '-destination-timeout', '180',
  '-parallel-testing-enabled', 'NO', '-maximum-concurrent-test-simulator-destinations', '1',
  '-derivedDataPath', path.resolve('ios/DerivedData/LaunchTests'),
  'CODE_SIGNING_ALLOWED=NO', 'ONLY_ACTIVE_ARCH=YES',
];
console.log('Building Release app and UI tests for the selected simulator', new Date().toISOString());
const build = spawnSync('xcodebuild', [
  ...common, '-jobs', '2', '-quiet', 'build-for-testing',
], { stdio: 'inherit', timeout: 480000 });
if (build.error) throw build.error;
if (build.status !== 0) process.exit(build.status ?? 1);
console.log('Built Release app. Booting the new simulator', new Date().toISOString());
if (device.state !== 'Booted') run('xcrun', ['simctl', 'boot', device.udid]);
const boot = spawnSync('xcrun', ['simctl', 'bootstatus', device.udid, '-b'], { stdio: 'inherit', timeout: 600000 });
if (boot.error) throw new Error(`Simulator boot failed before app testing: ${boot.error.message}`);
if (boot.status !== 0) throw new Error(`Simulator boot failed before app testing (${boot.status}).`);
// bootstatus can return while the simulator is still doing first-boot
// migrations. Give the Mac time to finish them before starting XCTest.
const bootedAt = Date.now();
const target = Math.max(8, evidence.cores * 4);
for (;;) {
  const [load] = os.loadavg();
  console.log(new Date().toISOString(), 'Post-boot load', load, 'target', target);
  if (load <= target || Date.now() - bootedAt >= 360000) break;
  await sleep(15000);
}
console.log('Starting UI tests', new Date().toISOString());
const result = spawnSync('xcodebuild', [
  ...common, '-resultBundlePath', path.join(output, 'Launch.xcresult'), 'test-without-building',
], { stdio: 'inherit', timeout: 840000 });
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);
console.log(`Native ${device.name} launch, interaction, rotation and resume tests passed on iOS ${runtime.version}.`);
