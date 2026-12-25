import { describe, expect, it } from 'vitest';
import { EXPLORER_DRAG_MIME, encodeExplorerDrag } from '@renderer/lib/terminal/file-drop';
import {
  acceptsDeviceDrag,
  deviceDropPaths,
  deviceTakesText,
  dropDoneText,
  planDeviceDrop,
} from './device-drop';

const BUILD = '/Users/emmaw/Library/Developer/Xcode/DerivedData/Pipeline/Build/Products';

describe('planDeviceDrop', () => {
  it('installs a built .app on a simulator and an .apk on Android, never the other way', () => {
    const paths = [`${BUILD}/Debug-iphonesimulator/Pipeline.app/`, '/work/app-debug.apk'];
    expect(planDeviceDrop(paths, 'ios')).toEqual({
      install: [`${BUILD}/Debug-iphonesimulator/Pipeline.app`],
      media: [],
      refused: ['/work/app-debug.apk'],
    });
    expect(planDeviceDrop(paths, 'android')).toEqual({
      install: ['/work/app-debug.apk'],
      media: [],
      refused: [`${BUILD}/Debug-iphonesimulator/Pipeline.app`],
    });
  });

  it('adds photos and videos to the library and refuses everything else', () => {
    expect(
      planDeviceDrop(
        ['/tmp/acme/shot.PNG', '/tmp/acme/clip.mov', '/tmp/acme/notes.txt', '/tmp/acme/App.ipa'],
        'ios',
      ),
    ).toEqual({
      install: [],
      media: ['/tmp/acme/shot.PNG', '/tmp/acme/clip.mov'],
      // A device build (.ipa) does not run on a simulator.
      refused: ['/tmp/acme/notes.txt', '/tmp/acme/App.ipa'],
    });
  });
});

describe('drop sources', () => {
  it('takes files from the explorer and from the file manager, nothing else', () => {
    expect(acceptsDeviceDrag([EXPLORER_DRAG_MIME])).toBe(true);
    expect(acceptsDeviceDrag(['Files'])).toBe(true);
    expect(acceptsDeviceDrag(['text/plain'])).toBe(false);
    expect(acceptsDeviceDrag(null)).toBe(false);
  });

  it("reads this computer's paths, never a host's - the devices are this computer's", () => {
    expect(
      deviceDropPaths({
        explorer: encodeExplorerDrag({ hostId: null, paths: ['/work/a.png'] }),
        osPaths: [],
      }),
    ).toEqual(['/work/a.png']);
    expect(
      deviceDropPaths({
        explorer: encodeExplorerDrag({ hostId: 'build-box', paths: ['/home/emmaw/a.png'] }),
        osPaths: [],
      }),
    ).toBeNull();
    // A file with no path (an image dragged out of a web page) is no file.
    expect(deviceDropPaths({ explorer: '', osPaths: ['', '/work/b.mov'] })).toEqual([
      '/work/b.mov',
    ]);
    expect(deviceDropPaths({ explorer: '', osPaths: [''] })).toBeNull();
  });
});

describe('drop notes', () => {
  it('names what the device takes', () => {
    expect(deviceTakesText('ios')).toBe('Drop a built .app, photos or videos on a simulator');
    expect(deviceTakesText('android')).toBe('Drop an .apk, photos or videos on an Android device');
  });

  it('says what was done and what was skipped', () => {
    expect(dropDoneText({ install: ['/a/Pipeline.app'], media: [], refused: [] })).toBe(
      'Installed Pipeline.app',
    );
    expect(dropDoneText({ install: [], media: ['/a.png', '/b.mov'], refused: ['/c.txt'] })).toBe(
      'Added 2 photos and videos - skipped 1 file the device does not take',
    );
    expect(dropDoneText({ install: ['/a.apk', '/b.apk'], media: ['/c.png'], refused: [] })).toBe(
      'Installed 2 apps, added 1 photo or video',
    );
  });
});
