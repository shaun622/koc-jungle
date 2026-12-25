// Simulator-only probe. Installed in the disposable Actions checkout after cap sync.
import fs from 'node:fs';
if (process.env.GITHUB_ACTIONS !== 'true' || process.env.GITHUB_REF !== 'refs/heads/verify/ios-115-launch') {
  throw new Error('Only the isolated simulator workflow can run this diagnostic.');
}
function insert(file, anchor, text) {
  const source = fs.readFileSync(file, 'utf8');
  if (source.split(anchor).length !== 2) throw new Error('Unexpected source in ' + file);
  fs.writeFileSync(file, source.replace(anchor, anchor + text));
}
insert('ios/App/App/SceneDelegate.swift', 'window?.makeKeyAndVisible()', String.raw`
        for seconds in [2.0, 5.0, 10.0, 20.0, 30.0, 45.0, 65.0, 85.0] {
            DispatchQueue.main.asyncAfter(deadline: .now() + seconds) { [weak self] in
                guard let controller = self?.window?.rootViewController as? CAPBridgeViewController,
                      let view = controller.webView else { return }
                let scheme = view.url?.scheme ?? "nil"
                NSLog("KOC_STAGE seconds=%.0f scheme=%@ loading=%@ progress=%.2f", seconds, scheme, String(view.isLoading), view.estimatedProgress)
                view.evaluateJavaScript("JSON.stringify({state:document.readyState,root:document.getElementById('root')?.childElementCount || 0,buttons:document.querySelectorAll('button').length,home:document.body?.innerText.includes('Create event') || false,res:performance.getEntriesByType('resource').length})") { value, error in
                    NSLog("KOC_DOM seconds=%.0f counts=%@ error=%@", seconds, value as? String ?? "none", String(error != nil))
                }
            }
        }
`);
// If 30 s is missed, record whether WebKit recovers. Keep the original verdict.
const testPath = 'ios/App/AppUITests/LaunchTests.swift';
const test = fs.readFileSync(testPath, 'utf8');
const target = 'XCTAssertTrue(app.buttons["Create event"].firstMatch.waitForExistence(timeout: 30), "Events UI did not render", file: file, line: line)';
if (!test.includes(target)) throw new Error('Unexpected launch check');
fs.writeFileSync(testPath, test.replace(target, `let ready = app.buttons["Create event"].firstMatch.waitForExistence(timeout: 30)
        if !ready {
            screenshot("missed-deadline")
            let recovered = app.buttons["Create event"].firstMatch.waitForExistence(timeout: 65)
            print("KOC_DELAYED_RECOVERY", recovered)
            screenshot("recovery-check")
        }
        XCTAssertTrue(ready, "Events UI did not render", file: file, line: line)`));
