import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { detectCommands } from './command-detect';
import {
  androidRunCommand,
  applicationIdOf,
  bundleIdOf,
  debugVariants,
  detectMobileCommands,
  gradleIncludes,
  gradleRunCommand,
  hiddenSchemes,
  isAndroidApp,
  isMacOnly,
  parseGradleRunConfigs,
  parseXcscheme,
} from './command-detect-mobile';
import { memFs } from './detect-fs.test-support';

const ROOT = '/work/production-pipeline';

/** One Gradle run configuration as the IDE writes it. */
function gradleConfig(
  name: string,
  tasks: string[],
  opts: { params?: string; path?: string; temporary?: boolean; env?: Record<string, string> } = {},
): string {
  const env = opts.env
    ? `<option name="env"><map>${Object.entries(opts.env)
        .map(([k, v]) => `<entry key="${k}" value="${v}" />`)
        .join('')}</map></option>`
    : '';
  return `
    <configuration name="${name}" type="GradleRunConfiguration" factoryName="Gradle"${opts.temporary ? ' temporary="true"' : ''}>
      <ExternalSystemSettings>
        ${env}
        <option name="executionName" />
        <option name="externalProjectPath" value="${opts.path ?? '$PROJECT_DIR$'}" />
        <option name="externalSystemIdString" value="GRADLE" />
        <option name="scriptParameters" value="${opts.params ?? ''}" />
        <option name="taskDescriptions"><list /></option>
        <option name="taskNames">
          <list>
            ${tasks.map((t) => `<option value="${t}" />`).join('\n')}
          </list>
        </option>
        <option name="vmOptions" />
      </ExternalSystemSettings>
      <method v="2" />
    </configuration>`;
}

const workspaceXml = (configs: string): string => `<?xml version="1.0" encoding="UTF-8"?>
<project version="4">
  <component name="ChangeListManager"><configuration name="not a run config" type="GradleRunConfiguration" /></component>
  <component name="RunManager" selected="Android App.app">
    <configuration name="app" type="AndroidRunConfigurationType" factoryName="Android App">
      <module name="acme.app" />
    </configuration>
    <configuration default="true" type="GradleRunConfiguration" factoryName="Gradle">
      <ExternalSystemSettings><option name="taskNames"><list><option value="build" /></list></option></ExternalSystemSettings>
    </configuration>
    ${configs}
  </component>
</project>`;

const APP_BUILD = `
plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.compose)
}
android {
    defaultConfig { applicationId = "com.acme.pipeline" }
    buildTypes {
        getByName("debug") { isMinifyEnabled = false }
        create("staging") { initWith(getByName("debug")) }
    }
    flavorDimensions += "version"
    productFlavors {
        create("development") {
            dimension = "version"
            applicationIdSuffix = ".development"
            buildConfigField("String", "API", "\\"https://dev.example.com\\"")
        }
        create("production") {
            dimension = "version"
        }
    }
}`;

const SETTINGS_KTS = `
pluginManagement { repositories { google() } }
rootProject.name = "production-pipeline"
// include(":old")
include(":app")
include(":core:ui", ":shared")
includeBuild("build-logic")
`;

describe('Gradle run configurations', () => {
  it('reads Gradle configurations from the RunManager only, skipping templates and other types', () => {
    const configs = parseGradleRunConfigs(
      workspaceXml(
        gradleConfig(
          'Run all tests',
          ['app:testDevelopmentDebugUnitTest', 'core:ui:testDebugUnitTest'],
          {
            params: '--rerun-tasks',
          },
        ) +
          gradleConfig(
            'PipelineRepositoryTest',
            [':app:testDebugUnitTest', '--tests', '&quot;com.acme.PipelineRepositoryTest&quot;'],
            { temporary: true },
          ),
      ),
    );
    expect(configs.map((c) => c.name)).toEqual(['Run all tests', 'PipelineRepositoryTest']);
    expect(configs[0]).toMatchObject({
      tasks: ['app:testDevelopmentDebugUnitTest', 'core:ui:testDebugUnitTest'],
      scriptParameters: '--rerun-tasks',
      projectPath: '',
      temporary: false,
    });
    // Entities decode: the IDE stores the quoted test filter as `&quot;`.
    expect(configs[1].tasks[2]).toBe('"com.acme.PipelineRepositoryTest"');
    expect(configs[1].temporary).toBe(true);
  });

  it('runs a configuration through the wrapper, in its sub-project with -p', () => {
    const [cfg] = parseGradleRunConfigs(
      gradleConfig('Lint shared', [':lint'], { path: '$PROJECT_DIR$/shared' }),
    );
    expect(gradleRunCommand(cfg, { dir: '', hasWrapper: true, platform: 'darwin' })).toBe(
      './gradlew -p shared :lint',
    );
    expect(gradleRunCommand(cfg, { dir: 'android', hasWrapper: false, platform: 'linux' })).toBe(
      'cd android && gradle -p shared :lint',
    );
  });

  it('skips a configuration rooted in a macro it cannot resolve', () => {
    expect(
      parseGradleRunConfigs(gradleConfig('Elsewhere', ['build'], { path: '$USER_HOME$/acme' })),
    ).toEqual([]);
  });

  it('puts the configuration’s environment in front of the command, quoted', () => {
    const [cfg] = parseGradleRunConfigs(
      gradleConfig('Staging tests', ['test'], {
        env: { API_URL: 'https://staging.example.com/a b' },
      }),
    );
    expect(gradleRunCommand(cfg, { dir: '', hasWrapper: true, platform: 'darwin' })).toBe(
      "API_URL='https://staging.example.com/a b' ./gradlew test",
    );
  });

  it('runs the Windows wrapper and never offers a line cmd.exe would expand', () => {
    const [plain, env, active] = parseGradleRunConfigs(
      gradleConfig('Unit tests', ['test', '--tests', '&quot;com.acme.*&quot;']) +
        gradleConfig('With env', ['test'], { env: { A: '1' } }) +
        gradleConfig('Percent', ['test', '-Pname=%USERNAME%']),
    );
    const win = { dir: '', hasWrapper: true, platform: 'win32' } as const;
    expect(gradleRunCommand(plain, win)).toBe('.\\gradlew.bat test --tests "com.acme.*"');
    expect(gradleRunCommand(env, win)).toBeNull();
    expect(gradleRunCommand(active, win)).toBeNull();
  });

  it('lists shared configurations first, then the workspace’s, temporary ones last, one per name', async () => {
    const fs = memFs({
      [`${ROOT}/settings.gradle.kts`]: SETTINGS_KTS,
      [`${ROOT}/gradlew`]: '',
      [`${ROOT}/.run/Assemble.run.xml`]: `<component name="ProjectRunConfigurationManager">${gradleConfig('Assemble', ['assemble'])}</component>`,
      [`${ROOT}/.idea/runConfigurations/Run_all_tests.xml`]: `<component name="ProjectRunConfigurationManager">${gradleConfig('Run all tests', ['test'])}</component>`,
      [`${ROOT}/.idea/workspace.xml`]: workspaceXml(
        gradleConfig('PipelineRepositoryTest', [':app:test'], { temporary: true }) +
          gradleConfig('Run all tests', ['test', '--offline']) +
          gradleConfig('Check', ['check']),
      ),
    });
    const [runs] = await detectMobileCommands(ROOT, fs, 'darwin', posix);
    expect(runs).toMatchObject({
      kind: 'gradle',
      label: 'Run configurations',
      runner: './gradlew',
    });
    expect(runs.commands.map((c) => [c.name, c.command])).toEqual([
      ['Assemble', './gradlew assemble'],
      // The shared file wins over the workspace's copy of the same name.
      ['Run all tests', './gradlew test'],
      ['Check', './gradlew check'],
      ['PipelineRepositoryTest', './gradlew :app:test'],
    ]);
    expect(runs.commands[0].key).toBe('gradle-run::Assemble');
  });
});

describe('Gradle build fallback', () => {
  it('reads included projects in both script dialects, never comments or includeBuild', () => {
    expect(gradleIncludes(SETTINGS_KTS)).toEqual([':app', ':core:ui', ':shared']);
    expect(
      gradleIncludes(`include ':app', ':feature:login'\ninclude 'wear'\n/* include ':gone' */`),
    ).toEqual([':app', ':feature:login', ':wear']);
  });

  it('knows an Android application module by its plugin in every spelling', () => {
    expect(isAndroidApp(APP_BUILD)).toBe(true);
    expect(isAndroidApp(`plugins { id 'com.android.application' }`)).toBe(true);
    expect(isAndroidApp(`apply plugin: "com.android.application"`)).toBe(true);
    expect(isAndroidApp(`plugins { id("com.android.library") }`)).toBe(false);
    expect(
      isAndroidApp(`// id("com.android.application")\nplugins { id("com.android.library") }`),
    ).toBe(false);
  });

  it('lists one debug variant per flavor, plain debug without flavors', () => {
    expect(debugVariants(APP_BUILD)).toEqual(['developmentDebug', 'productionDebug']);
    expect(debugVariants(`android { buildTypes { debug {} } }`)).toEqual(['debug']);
    // Groovy flavors are plain blocks; nested blocks are not flavors.
    expect(
      debugVariants(`android {
        productFlavors {
          free { applicationIdSuffix ".free"; buildConfigField "String", "X", "\\"{}\\"" }
          paid { ndk { abiFilters "arm64-v8a" } }
        }
      }`),
    ).toEqual(['freeDebug', 'paidDebug']);
  });

  it('combines flavors across dimensions in the declared order', () => {
    expect(
      debugVariants(`android {
        flavorDimensions("tier", "env")
        productFlavors {
          register("staging") { dimension = "env" }
          register("free") { dimension = "tier" }
          register("paid") { dimension = "tier" }
        }
      }`),
    ).toEqual(['freeStagingDebug', 'paidStagingDebug']);
  });

  it('gives up on variants it cannot name rather than offer a task that does not exist', () => {
    expect(
      debugVariants(`android {
        flavorDimensions "tier", "env"
        productFlavors { free {} staging {} }
      }`),
    ).toBeNull();
  });

  it('offers install per debug variant and assemble for each app module, then test and clean', async () => {
    const fs = memFs({
      [`${ROOT}/settings.gradle.kts`]: SETTINGS_KTS,
      [`${ROOT}/gradlew`]: '',
      [`${ROOT}/app/build.gradle.kts`]: APP_BUILD,
      [`${ROOT}/core/ui/build.gradle.kts`]: `plugins { alias(libs.plugins.android.library) }`,
      [`${ROOT}/shared/build.gradle`]: `plugins { id 'org.jetbrains.kotlin.multiplatform' }`,
      // Part of the root's build, not projects of their own.
      [`${ROOT}/buildSrc/settings.gradle.kts`]: '',
      [`${ROOT}/build-logic/settings.gradle.kts`]: '',
    });
    const groups = await detectMobileCommands(ROOT, fs, 'linux', posix);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({
      kind: 'gradle',
      label: 'settings.gradle.kts',
      runner: './gradlew',
    });
    expect(groups[0].commands.map((c) => [c.name, c.command])).toEqual([
      ['app:installDevelopmentDebug', './gradlew :app:installDevelopmentDebug'],
      ['app:installProductionDebug', './gradlew :app:installProductionDebug'],
      ['app:assembleDebug', './gradlew :app:assembleDebug'],
      ['test', './gradlew test'],
      ['clean', './gradlew clean'],
    ]);
  });

  it('finds a Gradle project in a sub-folder and runs it from there', async () => {
    const fs = memFs({
      [`${ROOT}/package.json`]: JSON.stringify({ scripts: { start: 'react-native start' } }),
      [`${ROOT}/android/settings.gradle`]: `include ':app'`,
      [`${ROOT}/android/gradlew`]: '',
      [`${ROOT}/android/app/build.gradle`]: `apply plugin: "com.android.application"`,
      // Build output and dependencies are never searched.
      [`${ROOT}/node_modules/some-lib/android/settings.gradle`]: `include ':lib'`,
      [`${ROOT}/build/settings.gradle`]: '',
    });
    const groups = await detectCommands(ROOT, fs, 'linux', posix);
    expect(groups.map((g) => g.label)).toEqual(['package.json', 'android/settings.gradle']);
    expect(groups[1].commands[0].command).toBe('cd android && ./gradlew :app:installDebug');
  });
});

/** The app target's id in the project, as the scheme and the pbxproj name it. */
const TARGET = '8D3A1F2B2C4E5A6B7C8D9E0F';

const SCHEME = (opts: {
  app?: string;
  config?: string;
  tests?: boolean;
  plan?: boolean;
}): string => `<?xml version="1.0" encoding="UTF-8"?>
<Scheme LastUpgradeVersion = "1600" version = "1.7">
   <BuildAction parallelizeBuildables = "YES" buildImplicitDependencies = "YES">
      <BuildActionEntries>
         <BuildActionEntry buildForTesting = "YES" buildForRunning = "YES">
            <BuildableReference BuildableIdentifier = "primary" BuildableName = "${opts.app ?? 'Pipeline.app'}" BlueprintName = "Pipeline" ReferencedContainer = "container:Pipeline.xcodeproj">
            </BuildableReference>
         </BuildActionEntry>
      </BuildActionEntries>
   </BuildAction>
   <TestAction buildConfiguration = "Debug" selectedDebuggerIdentifier = "Xcode.DebuggerFoundation.Debugger.LLDB">
      ${opts.plan ? '<TestPlans><TestPlanReference reference = "container:Pipeline.xctestplan" default = "YES"></TestPlanReference></TestPlans>' : ''}
      <Testables>
         ${opts.tests ? '<TestableReference skipped = "NO"><BuildableReference BuildableName = "PipelineTests.xctest" BlueprintName = "PipelineTests"></BuildableReference></TestableReference>' : ''}
      </Testables>
   </TestAction>
   <LaunchAction buildConfiguration = "${opts.config ?? 'Debug'}" launchStyle = "0">
      <BuildableProductRunnable runnableDebuggingMode = "0">
         <BuildableReference BuildableIdentifier = "primary" BlueprintIdentifier = "${TARGET}" BuildableName = "${opts.app ?? 'Pipeline.app'}" BlueprintName = "Pipeline" ReferencedContainer = "container:Pipeline.xcodeproj">
         </BuildableReference>
      </BuildableProductRunnable>
   </LaunchAction>
</Scheme>`;

const SHARED = `${ROOT}/iosApp/Pipeline.xcodeproj/xcshareddata/xcschemes`;

describe('Xcode schemes', () => {
  it('reads the launch configuration, the app it runs and whether it has tests', () => {
    expect(
      parseXcscheme('Pipeline Dev', SCHEME({ config: 'DevelopmentDebug', tests: true })),
    ).toEqual({
      name: 'Pipeline Dev',
      target: TARGET,
      configuration: 'DevelopmentDebug',
      app: 'Pipeline.app',
      testable: true,
    });
    expect(parseXcscheme('Plan', SCHEME({ plan: true })).testable).toBe(true);
    expect(parseXcscheme('Framework', SCHEME({ app: 'PipelineKit.framework' })).app).toBeNull();
  });

  it('builds, tests and runs a scheme on the booted simulator', async () => {
    const fs = memFs({
      [`${SHARED}/Pipeline Dev.xcscheme`]: SCHEME({ config: 'DevelopmentDebug', tests: true }),
      [`${ROOT}/iosApp/Pipeline.xcodeproj/project.pbxproj`]: 'SDKROOT = auto;',
    });
    const [group] = await detectMobileCommands(ROOT, fs, 'darwin', posix);
    expect(group).toMatchObject({
      kind: 'xcode',
      label: 'iosApp/Pipeline.xcodeproj',
      runner: 'xcodebuild',
    });
    const [run, build, test] = group.commands;
    expect(group.commands.map((c) => c.name)).toEqual([
      'Pipeline Dev',
      'Pipeline Dev (build)',
      'Pipeline Dev (test)',
    ]);
    expect(build.command).toBe(
      "xcodebuild -project iosApp/Pipeline.xcodeproj -scheme 'Pipeline Dev' -configuration DevelopmentDebug -destination 'generic/platform=iOS Simulator' build",
    );
    expect(test.command).toMatch(
      /^xcodebuild -project iosApp\/Pipeline\.xcodeproj -scheme 'Pipeline Dev' -destination "id=\$\(xcrun simctl list devices booted \| grep -m1 -oE '.+'\)" test$/,
    );
    // Run builds into a folder of its own so it knows where the .app lands.
    const dd =
      /-derivedDataPath "(\$HOME\/Library\/Developer\/Xcode\/DerivedData\/double0-Pipeline-[0-9a-f]{8})"/.exec(
        run.command,
      )?.[1];
    expect(dd).toBeTruthy();
    const app = `${dd}/Build/Products/DevelopmentDebug-iphonesimulator/Pipeline.app`;
    expect(run.command.split(' && ')).toEqual([
      'open -a Simulator',
      `xcodebuild -project iosApp/Pipeline.xcodeproj -scheme 'Pipeline Dev' -configuration DevelopmentDebug -destination 'generic/platform=iOS Simulator' -derivedDataPath "${dd}" build`,
      `xcrun simctl install booted "${app}"`,
      `xcrun simctl launch --console-pty --terminate-running-process booted "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "${app}/Info.plist")"`,
    ]);
    expect(run.detail).toBe('build DevelopmentDebug, install and launch on the booted simulator');
  });

  it('builds through a workspace beside the project and lists user schemes not hidden', async () => {
    const userSchemes = `${ROOT}/Pipeline.xcodeproj/xcuserdata/emmaw.xcuserdatad/xcschemes`;
    const fs = memFs({
      [`${ROOT}/Pipeline.xcodeproj/xcshareddata/xcschemes/Pipeline.xcscheme`]: SCHEME({}),
      [`${userSchemes}/Scratch.xcscheme`]: SCHEME({}),
      [`${userSchemes}/Hidden.xcscheme`]: SCHEME({}),
      [`${userSchemes}/xcschememanagement.plist`]: `<plist><dict><key>SchemeUserState</key><dict>
        <key>Hidden.xcscheme_^#shared#^_</key><dict><key>isShown</key><false/><key>orderHint</key><integer>1</integer></dict>
        <key>Scratch.xcscheme_^#shared#^_</key><dict><key>orderHint</key><integer>2</integer></dict>
      </dict></dict></plist>`,
      [`${ROOT}/Pipeline.xcworkspace/contents.xcworkspacedata`]: '<Workspace />',
    });
    const [group] = await detectMobileCommands(ROOT, fs, 'darwin', posix);
    expect(group.label).toBe('Pipeline.xcworkspace');
    expect(group.commands.map((c) => c.name)).toEqual([
      'Pipeline',
      'Pipeline (build)',
      'Scratch',
      'Scratch (build)',
    ]);
    expect(group.commands[1].command).toMatch(
      /^xcodebuild -workspace Pipeline\.xcworkspace -scheme Pipeline /,
    );
  });

  it('offers no simulator rows for a macOS-only project', async () => {
    expect(isMacOnly('SDKROOT = macosx;')).toBe(true);
    expect(isMacOnly('SDKROOT = macosx; SDKROOT = iphoneos;')).toBe(false);
    const fs = memFs({
      [`${SHARED}/Pipeline.xcscheme`]: SCHEME({ tests: true }),
      [`${ROOT}/iosApp/Pipeline.xcodeproj/project.pbxproj`]: 'SDKROOT = macosx;',
    });
    const [group] = await detectMobileCommands(ROOT, fs, 'darwin', posix);
    expect(group.commands.map((c) => c.command)).toEqual([
      'xcodebuild -project iosApp/Pipeline.xcodeproj -scheme Pipeline -configuration Debug build',
      "xcodebuild -project iosApp/Pipeline.xcodeproj -scheme Pipeline -destination 'platform=macOS' test",
    ]);
  });

  it('lists Xcode schemes on macOS only - xcodebuild exists nowhere else', async () => {
    const fs = memFs({ [`${SHARED}/Pipeline.xcscheme`]: SCHEME({}) });
    expect(await detectMobileCommands(ROOT, fs, 'linux', posix)).toEqual([]);
    expect(await detectMobileCommands(ROOT, fs, 'win32', posix)).toEqual([]);
  });

  it('reads hidden scheme names off the management plist', () => {
    expect([
      ...hiddenSchemes(
        '<key>A b.xcscheme</key><dict><key>isShown</key><false/></dict><key>C.xcscheme</key><dict></dict>',
      ),
    ]).toEqual(['A b']);
  });
});

/** A project file with the app target's configurations, as Xcode writes it. */
const PBXPROJ = (bundleId: string): string => `// !$*UTF8*$!
{
	objects = {
/* Begin PBXNativeTarget section */
		${TARGET} /* Pipeline */ = {
			isa = PBXNativeTarget;
			buildConfigurationList = 4B1C2D3E4F5A6B7C8D9E0F1A /* Build configuration list for PBXNativeTarget "Pipeline" */;
			name = Pipeline;
		};
		9F8E7D6C5B4A39281706F5E4 /* PipelineTests */ = {
			isa = PBXNativeTarget;
			buildConfigurationList = 0A0B0C0D0E0F101112131415 /* Build configuration list for PBXNativeTarget "PipelineTests" */;
		};
/* End PBXNativeTarget section */
		4B1C2D3E4F5A6B7C8D9E0F1A /* Build configuration list for PBXNativeTarget "Pipeline" */ = {
			isa = XCConfigurationList;
			buildConfigurations = (
				1A2B3C4D5E6F708192A3B4C5 /* Debug */,
				2B3C4D5E6F708192A3B4C5D6 /* Development Debug */,
			);
		};
		1A2B3C4D5E6F708192A3B4C5 /* Debug */ = {
			isa = XCBuildConfiguration;
			buildSettings = {
				PRODUCT_BUNDLE_IDENTIFIER = com.acme.pipeline;
				PRODUCT_NAME = "$(TARGET_NAME)";
				SDKROOT = iphoneos;
			};
			name = Debug;
		};
		2B3C4D5E6F708192A3B4C5D6 /* Development Debug */ = {
			isa = XCBuildConfiguration;
			buildSettings = {
				PRODUCT_BUNDLE_IDENTIFIER = "${bundleId}";
			};
			name = "Development Debug";
		};
	};
}`;

describe('run rows with the device tab', () => {
  it('reads the bundle id of the scheme’s target in its configuration, never an expansion', () => {
    const pbx = PBXPROJ('com.acme.pipeline.dev');
    expect(bundleIdOf(pbx, TARGET, 'Debug')).toBe('com.acme.pipeline');
    expect(bundleIdOf(pbx, TARGET, 'Development Debug')).toBe('com.acme.pipeline.dev');
    // Set through a build variable or an .xcconfig: the build's to resolve.
    expect(bundleIdOf(PBXPROJ('$(BASE_ID).dev'), TARGET, 'Development Debug')).toBeNull();
    expect(bundleIdOf(pbx, TARGET, 'Release')).toBeNull();
    expect(bundleIdOf(pbx, 'FFFFFFFFFFFFFFFFFFFFFFFF', 'Debug')).toBeNull();
  });

  it('runs a scheme on the session’s simulator headless - never in the simulator’s own window', async () => {
    const fs = memFs({
      [`${SHARED}/Pipeline.xcscheme`]: SCHEME({ tests: true }),
      [`${ROOT}/iosApp/Pipeline.xcodeproj/project.pbxproj`]: PBXPROJ('com.acme.pipeline.dev'),
    });
    const [group] = await detectMobileCommands(ROOT, fs, 'darwin', posix, { devices: true });
    const [run, build, test] = group.commands;
    expect(group.commands.map((c) => c.name)).toEqual([
      'Pipeline',
      'Pipeline (build)',
      'Pipeline (test)',
    ]);
    expect(run.device).toEqual({ platform: 'ios', appId: 'com.acme.pipeline' });
    expect(run.detail).toBe("build Debug, install and launch on the session's simulator");
    expect(run.command).not.toContain('open -a');
    expect(run.command).not.toMatch(/\bbooted "/);
    expect(run.command).toContain('xcrun simctl install "$DOUBLE0_DEVICE" ');
    expect(run.command).toContain(
      'xcrun simctl launch --console-pty --terminate-running-process "$DOUBLE0_DEVICE" ',
    );
    // The other rows are the same with or without the device tab.
    const [, plainBuild, plainTest] = (await detectMobileCommands(ROOT, fs, 'darwin', posix))[0]
      .commands;
    expect([build, test]).toEqual([plainBuild, plainTest]);
  });

  it('keeps the old run row without the device tab', async () => {
    const fs = memFs({ [`${SHARED}/Pipeline.xcscheme`]: SCHEME({}) });
    const [run] = (await detectMobileCommands(ROOT, fs, 'darwin', posix))[0].commands;
    expect(run.command.startsWith('open -a Simulator && ')).toBe(true);
    expect(run.device).toBeUndefined();
  });

  it('runs an app whose bundle id it cannot read all the same, following no logs', async () => {
    const fs = memFs({ [`${SHARED}/Pipeline.xcscheme`]: SCHEME({}) });
    const [run] = (await detectMobileCommands(ROOT, fs, 'darwin', posix, { devices: true }))[0]
      .commands;
    expect(run.device).toEqual({ platform: 'ios' });
  });

  it('reads the application id a debug variant installs under', () => {
    expect(applicationIdOf(APP_BUILD, ['development'])).toBe('com.acme.pipeline.development');
    expect(applicationIdOf(APP_BUILD, ['production'])).toBe('com.acme.pipeline');
    // Groovy, the namespace when no id is set, the debug build type's suffix.
    expect(
      applicationIdOf(
        `android { namespace 'com.acme.app'\n buildTypes { debug { applicationIdSuffix '.debug' } } }`,
        [],
      ),
    ).toBe('com.acme.app.debug');
    // A flavor's own id wins over defaultConfig's.
    expect(
      applicationIdOf(
        `android { defaultConfig { applicationId = "com.acme.app" }
          productFlavors { create("demo") { applicationId = "com.acme.demo" } } }`,
        ['demo'],
      ),
    ).toBe('com.acme.demo');
  });

  it('names no application id it would have to guess', () => {
    expect(
      applicationIdOf(`android { defaultConfig { applicationId = libs.versions.id.get() } }`, []),
    ).toBeNull();
    expect(
      applicationIdOf(`android { defaultConfig { applicationId = "com.acme.$flavor" } }`, []),
    ).toBeNull();
    expect(
      applicationIdOf(
        `android { defaultConfig { applicationId = "com.acme.app"; applicationIdSuffix = suffix } }`,
        [],
      ),
    ).toBeNull();
    expect(applicationIdOf(`android { compileSdk = 35 }`, [])).toBeNull();
  });

  it('installs and launches each debug variant whose id it can read, before the plain rows', async () => {
    const fs = memFs({
      [`${ROOT}/settings.gradle.kts`]: SETTINGS_KTS,
      [`${ROOT}/gradlew`]: '',
      [`${ROOT}/app/build.gradle.kts`]: APP_BUILD,
    });
    const [group] = await detectMobileCommands(ROOT, fs, 'linux', posix, { devices: true });
    expect(group.commands.map((c) => c.name)).toEqual([
      'app (run developmentDebug)',
      'app (run productionDebug)',
      'app:installDevelopmentDebug',
      'app:installProductionDebug',
      'app:assembleDebug',
      'test',
      'clean',
    ]);
    expect(group.commands[0].device).toEqual({
      platform: 'android',
      appId: 'com.acme.pipeline.development',
    });
    expect(group.commands[0].command).toMatch(
      /^env \$\{DOUBLE0_DEVICE:\+ANDROID_SERIAL="\$DOUBLE0_DEVICE"\} \.\/gradlew :app:installDevelopmentDebug && .* shell monkey -p com\.acme\.pipeline\.development -c android\.intent\.category\.LAUNCHER 1$/,
    );
    // No device tab, or a Windows shell (the line is POSIX): no run rows.
    for (const [platform, opts] of [
      ['linux', {}],
      ['win32', { devices: true }],
    ] as const) {
      const [g] = await detectMobileCommands(ROOT, fs, platform, posix, opts);
      expect(g.commands.some((c) => c.device)).toBe(false);
    }
  });
});

/**
 * The run lines under real shells over fake tools that log their argv: the
 * device the dock named goes to every step, and the fallbacks run in order.
 * zsh splits no unquoted expansion - the Android line must read the same in
 * it as in sh.
 */
describe.skipIf(process.platform === 'win32')('run lines under a real shell', () => {
  const shells = ['/bin/sh', '/bin/zsh', '/bin/bash'].filter((s) => {
    try {
      return spawnSync(s, ['-c', 'true'], { timeout: 5_000 }).status === 0;
    } catch {
      return false;
    }
  });

  function sandbox(tools: Record<string, string>): { dir: string; log: () => string[] } {
    const dir = mkdtempSync(join(tmpdir(), 'double0-runline-'));
    for (const [name, body] of Object.entries(tools)) {
      const file = join(dir, name);
      writeFileSync(file, `#!/bin/sh\nprintf '%s\\n' "${name} $*" >> "${dir}/log"\n${body}\n`);
      chmodSync(file, 0o755);
    }
    return {
      dir,
      log: () => {
        try {
          return readFileSync(join(dir, 'log'), 'utf8').trim().split('\n');
        } catch {
          return [];
        }
      },
    };
  }

  const run = (
    shell: string,
    dir: string,
    line: string,
  ): { status: number | null; err: string } => {
    const r = spawnSync(shell, ['-c', line], {
      cwd: dir,
      env: { PATH: `${dir}:/usr/bin:/bin`, HOME: dir },
      encoding: 'utf8',
      timeout: 10_000,
    });
    return { status: r.status, err: r.stderr };
  };

  async function iosLine(): Promise<string> {
    const fs = memFs({ [`${SHARED}/Pipeline.xcscheme`]: SCHEME({}) });
    return (await detectMobileCommands(ROOT, fs, 'darwin', posix, { devices: true }))[0].commands[0]
      .command;
  }

  const UDID = 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE';
  const BOOTED = '11111111-2222-3333-4444-555555555555';
  const IPHONE = '99999999-8888-7777-6666-555555555555';

  it('boots, installs and launches on the simulator the dock named', async () => {
    const line = await iosLine();
    for (const shell of shells) {
      const box = sandbox({ xcrun: '', xcodebuild: '' });
      try {
        expect(run(shell, box.dir, `DOUBLE0_DEVICE=${UDID}; ${line}`).status).toBe(0);
        const steps = box.log().filter((l) => !l.startsWith('xcodebuild'));
        expect(steps.map((l) => l.split(' ').slice(0, 3).join(' '))).toEqual(
          expect.arrayContaining([
            'xcrun simctl bootstatus',
            'xcrun simctl install',
            'xcrun simctl launch',
          ]),
        );
        for (const l of steps.filter((s) => !s.startsWith('xcrun simctl boot '))) {
          expect(l).toContain(UDID);
        }
        expect(box.log().some((l) => l.includes('simctl list'))).toBe(false);
        expect(box.log().some((l) => l.startsWith('xcodebuild'))).toBe(true);
      } finally {
        rmSync(box.dir, { recursive: true, force: true });
      }
    }
  });

  it('falls back to the booted simulator, then to the first iPhone that can boot', async () => {
    const line = await iosLine();
    for (const shell of shells) {
      for (const [listing, want] of [
        [`printf '    iPhone 17 (${BOOTED}) (Booted)\\n'`, BOOTED],
        [
          `case "$*" in *booted*) ;; *) printf '    iPad (${UDID}) (Shutdown)\\n    iPhone 17 (${IPHONE}) (Shutdown)\\n' ;; esac`,
          IPHONE,
        ],
      ] as const) {
        const box = sandbox({ xcrun: listing, xcodebuild: '' });
        try {
          expect(run(shell, box.dir, `DOUBLE0_DEVICE=; ${line}`).status).toBe(0);
          expect(box.log().find((l) => l.startsWith('xcrun simctl install'))).toContain(want);
        } finally {
          rmSync(box.dir, { recursive: true, force: true });
        }
      }
    }
  });

  it('stops before the build, saying why, when there is no simulator at all', async () => {
    const line = await iosLine();
    for (const shell of shells) {
      const box = sandbox({ xcrun: '', xcodebuild: '' });
      try {
        const r = run(shell, box.dir, `DOUBLE0_DEVICE=; ${line}`);
        expect(r.status).not.toBe(0);
        expect(r.err).toContain('No iOS simulator to run on');
        expect(box.log().some((l) => l.startsWith('xcodebuild'))).toBe(false);
      } finally {
        rmSync(box.dir, { recursive: true, force: true });
      }
    }
  });

  it('installs and launches an Android app on the serial the dock named, or wherever adb goes', () => {
    const line = androidRunCommand({
      cd: '',
      gradle: './gradlew',
      task: ':app:installDebug',
      appId: 'com.acme.pipeline',
      platform: 'linux',
    });
    const record = `printf '%s\\n' "serial=\${ANDROID_SERIAL-unset}" >> "$PWD/log"`;
    for (const shell of shells) {
      for (const [device, serial] of [
        ['emulator-5554', 'emulator-5554'],
        ['', 'unset'],
      ]) {
        const box = sandbox({ gradlew: record, adb: record });
        try {
          expect(
            run(
              shell,
              box.dir,
              `DOUBLE0_DEVICE=${device}; ${line.replace('./gradlew', `"${box.dir}/gradlew"`)}`,
            ).status,
          ).toBe(0);
          expect(box.log()).toEqual([
            'gradlew :app:installDebug',
            `serial=${serial}`,
            'adb shell monkey -p com.acme.pipeline -c android.intent.category.LAUNCHER 1',
            `serial=${serial}`,
          ]);
        } finally {
          rmSync(box.dir, { recursive: true, force: true });
        }
      }
    }
  });
});
