# iOS launch verification

## Release checks

In Xcode Cloud, **iOS Launch Verification** runs on pushes to `main` alongside the separate **Default** archive workflow. It uses the shared App scheme in `ios/App/App.xcworkspace`, its Release Test action, the latest release Xcode and the matching iOS simulators. The Test action is required to pass and has no distribution steps.

Before submitting a version, match the archive's source commit to the test run. In the Test action, expand both cases under LaunchTests and confirm both the iPhone 17 Pro Max and iPad Pro 13-inch (M5) passed each case.

- `testRepeatedColdLaunchAndInteractiveWebUI` requires three fresh launches, a hittable Create event button, the demo option, closing the panel and a successful return to Events on each launch.
- `testLandscapeAndBackgroundResume` verifies the interface after three orientation changes, backgrounding, resuming and opening the event creator.

The archive and test runs have separate build numbers. Select the **archive** in App Store Connect. A successful archive alone does not verify native launch. A test action does not submit a release.

## Independent fallback

In GitHub Actions, manually run **iOS 27 native launch regression (manual fallback)** against the revision being verified. The two jobs use the same Release tests. No Apple signing credentials are needed. The fallback uses Xcode and iOS 27.2 explicitly because of the [documented iOS 27.0 runtime issue](https://github.com/actions/runner-images/issues/15553). If a runner image retires that version, update the developer directory and runtime together after checking the installed image.

Each job builds before boot, logs the host load after boot and waits up to six minutes for load to settle. A separate step limit reserves time to upload the environment, launch log, test summary, attachments and result bundle when available. An unallocated runner has no test result. Treat a timeout, missing result or skipped test as unverified. Inspect the last log stage and any attachments before changing application behavior or XCTest deadlines.
