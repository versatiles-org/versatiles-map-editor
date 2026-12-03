import { expect, test } from './lib/test.js';
import type { Frame, FrameLocator, Page } from '@playwright/test';
import { decodeState, encodeState, type Bounds, type MapState } from '../packages/map-state/src/index.js';
import { mapCamera } from '../packages/map-state/src/maplibre/index.js';
import {
	menuItem,
	project,
	storedCamera,
	sharedMap,
	storedSharedSettings,
	type SharedSettings,
	storedState,
	waitForMapIsIdle,
	showView,
	waitForMapIsReady,
	type MapWindow,
	PREVIEW_TIMEOUT,
	sidebar
} from './lib/utils.js';

// The visible area (frame) of a map: what a shared or embedded map shows completely.

const frame: Bounds = [13.3, 52.45, 13.5, 52.55];
const elements: MapState['elements'] = [{ type: 'marker', point: [13.4, 52.5] }];

/** The pixels of the frame on the page. */
async function frameOnPage(page: Page, [west, south, east, north]: Bounds) {
	const [left, top] = await project(page, [west, north]);
	const [right, bottom] = await project(page, [east, south]);
	return { left, top, right, bottom };
}

/** The pixel of a point once the map has come to rest, e.g. after the inertia of a drag. */
async function settledPosition(page: Page, point: [number, number]): Promise<[number, number]> {
	let last = await project(page, point);
	for (let i = 0; i < 50; i++) {
		await page.waitForTimeout(100);
		const next = await project(page, point);
		if (Math.abs(next[0] - last[0]) < 0.5 && Math.abs(next[1] - last[1]) < 0.5) return next;
		last = next;
	}
	return last;
}

test('a shared map shows its frame completely in the viewer; the editor shows its elements', async ({ page }) => {
	// the viewer, in a window of another shape
	await page.setViewportSize({ width: 500, height: 800 });
	await page.goto('/view/#' + encodeState({ frame: { bounds: frame }, elements }));
	await waitForMapIsReady(page);
	const shown = await frameOnPage(page, frame);
	expect(shown.left).toBeGreaterThanOrEqual(9);
	expect(shown.right).toBeLessThanOrEqual(500 - 9);
	expect(shown.top).toBeGreaterThanOrEqual(0);
	expect(shown.bottom).toBeLessThanOrEqual(800);
	// it fills the width, the narrower side
	expect(shown.right - shown.left).toBeGreaterThan(450);

	// the editor shows the elements, here a marker, in the middle between its bars: the top bar, the
	// tools, the sidebar and the status line; whatever the frame, and wherever its author looked last
	await page.setViewportSize({ width: 1280, height: 720 });
	await page.goto('/#' + encodeState({ frame: { bounds: frame }, elements }));
	await waitForMapIsReady(page);
	const [x, y] = await project(page, [13.4, 52.5]);
	expect(x).toBeCloseTo((48 + 1280 - 250) / 2, -1);
	expect(y).toBeCloseTo((44 + 720 - 26) / 2, -1);
	// the frame is kept
	await expect.poll(async () => (await storedState(page)).frame?.bounds).toStrictEqual(frame);
});

test('a shared map opens rotated and tilted, with its frame completely in the window', async ({ page }) => {
	/** The rectangle around the corners of the frame on the page, as the map shows them. */
	const corners = async () => {
		const points = await Promise.all(
			[
				[frame[0], frame[1]],
				[frame[2], frame[1]],
				[frame[2], frame[3]],
				[frame[0], frame[3]]
			].map((corner) => project(page, corner as [number, number]))
		);
		const [xs, ys] = [points.map(([x]) => x), points.map(([, y]) => y)];
		return { left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) };
	};
	const camera = () =>
		page.evaluate(() => {
			const { map } = window as unknown as MapWindow;
			return { bearing: map.getBearing(), pitch: map.getPitch() };
		});

	for (const [width, height] of [
		[900, 500],
		[400, 700]
	]) {
		await test.step(`in a window of ${width} × ${height}`, async () => {
			await page.setViewportSize({ width, height });
			await page.goto('about:blank');
			await page.goto('/view/#' + encodeState({ frame: { bounds: frame, bearing: 40, pitch: 50 }, elements }));
			await waitForMapIsReady(page);
			expect(await camera()).toStrictEqual({ bearing: 40, pitch: 50 });
			// within the padding of the map and of the frame (10 px each), and as large as possible: it
			// reaches two edges
			const shown = await corners();
			expect(shown.left).toBeGreaterThanOrEqual(19);
			expect(shown.top).toBeGreaterThanOrEqual(19);
			expect(shown.right).toBeLessThanOrEqual(width - 19);
			expect(shown.bottom).toBeLessThanOrEqual(height - 19);
			expect(Math.min(shown.left, shown.top)).toBeLessThan(21);
			// in the middle
			expect(Math.abs(shown.left - (width - shown.right))).toBeLessThan(2);
			expect(Math.abs(shown.top - (height - shown.bottom))).toBeLessThan(2);
		});
	}

	// the editor stays north-up and seen from straight above, and keeps how the shared map is turned
	await page.setViewportSize({ width: 1280, height: 720 });
	await page.goto('about:blank');
	await page.goto('/#' + encodeState({ frame: { bounds: frame, bearing: 40, pitch: 50 }, elements }));
	await waitForMapIsReady(page);
	expect(await camera()).toStrictEqual({ bearing: 0, pitch: 0 });
	await expect
		.poll(async () => (await storedState(page)).frame)
		.toStrictEqual({ bounds: frame, bearing: 40, pitch: 50 });
});

test('visitors rotate and tilt a shared map, back with the compass, unless the author locked it', async ({ page }) => {
	const camera = async () => {
		const { bearing, pitch } = await page.evaluate(() => {
			const { map } = window as unknown as MapWindow;
			return { bearing: map.getBearing(), pitch: map.getPitch() };
		});
		return { bearing: Math.round(bearing), pitch: Math.round(pitch) };
	};
	/**
	 * Drag with the right mouse button, which turns the map: sideways rotates, up and down tilts.
	 * Until the map has stopped: its inertia, which starts a frame after the drag, would otherwise
	 * cancel what comes next, e.g. the compass turning it back.
	 */
	const turn = async (dx: number, dy: number) => {
		await page.mouse.move(400, 300);
		await page.mouse.down({ button: 'right' });
		await page.mouse.move(400 + dx, 300 + dy, { steps: 5 });
		await page.mouse.up({ button: 'right' });
		await expect.poll(() => page.evaluate(() => (window as unknown as MapWindow).map.isMoving())).toBe(false);
	};
	const open = async (settings: SharedSettings) => {
		await page.goto('about:blank');
		await page.goto('/view/#' + encodeState({ ...sharedMap(settings), elements }));
		await waitForMapIsReady(page);
	};
	const compass = page.getByRole('button', { name: 'Reset rotation and tilt' });
	await page.setViewportSize({ width: 800, height: 600 });

	await test.step('free: the map turns, and the compass turns it back to how it opened', async () => {
		await open({ bounds: frame, bearing: 30, pitch: 20, canRotate: true, canTilt: true });
		expect(await camera()).toStrictEqual({ bearing: 30, pitch: 20 });
		await turn(120, -60);
		const turned = await camera();
		expect(turned.bearing).not.toBe(30);
		expect(turned.pitch).toBeGreaterThan(20);
		// not steeper than the largest tilt; in the page, which gets no release of the button outside it
		await turn(0, -290);
		expect((await camera()).pitch).toBeLessThanOrEqual(60);
		await compass.click();
		await expect.poll(camera).toStrictEqual({ bearing: 30, pitch: 20 });
	});

	await test.step('a map that is not turned can be turned too', async () => {
		await open({ bounds: frame, canRotate: true, canTilt: true });
		await turn(120, -60);
		const turned = await camera();
		expect(turned.bearing).not.toBe(0);
		expect(turned.pitch).toBeGreaterThan(0);
		await compass.click();
		await expect.poll(camera).toStrictEqual({ bearing: 0, pitch: 0 });
	});

	await test.step('only the tilt is free: the rotation stays', async () => {
		await open({ bounds: frame, bearing: 30, canTilt: true });
		await turn(120, -60);
		const turned = await camera();
		expect(turned.bearing).toBe(30);
		expect(turned.pitch).toBeGreaterThan(0);
	});

	await test.step('only the rotation is free: the tilt stays', async () => {
		await open({ bounds: frame, pitch: 40, canRotate: true });
		await turn(120, -60);
		const turned = await camera();
		expect(turned.bearing).not.toBe(0);
		expect(turned.pitch).toBe(40);
	});

	await test.step('a map without the buttons for zooming has no compass either', async () => {
		await page.goto('about:blank');
		await page.goto(
			'/view/#' +
				encodeState({
					frame: { bounds: frame },
					meta: { viewer: { zoomButtons: false, reset: true, canRotate: true, canTilt: true } },
					elements
				})
		);
		await waitForMapIsReady(page);
		await expect(page.getByRole('button', { name: 'Reset view' })).toBeVisible();
		await expect(page.getByRole('button', { name: 'Zoom in' })).toHaveCount(0);
		await expect(compass).toHaveCount(0);
		// the map still turns
		await turn(120, -60);
		expect((await camera()).bearing).not.toBe(0);
	});

	await test.step('by default the map is not turned by its visitors, and has no compass', async () => {
		await open({ bounds: frame, bearing: -45 });
		await turn(120, -60);
		expect(await camera()).toStrictEqual({ bearing: -45, pitch: 0 });
		await expect(page.getByRole('button', { name: 'Zoom in' })).toBeVisible();
		await expect(compass).toHaveCount(0);
	});

	await test.step('visitors move the map and zoom, unless that is switched off', async () => {
		const place = () =>
			page.evaluate(() => {
				const { map } = window as unknown as MapWindow;
				return { lng: map.getCenter().lng, zoom: map.getZoom() };
			});
		/** Drag the map to the left, and turn the wheel to zoom in. */
		const moveAndZoom = async () => {
			await page.mouse.move(400, 300);
			await page.mouse.down();
			await page.mouse.move(250, 300, { steps: 5 });
			await page.mouse.up();
			// after the drag has ended: a map that still moves may not take the wheel
			await waitForMapIsIdle(page);
			await page.mouse.wheel(0, -400);
			await waitForMapIsIdle(page);
		};
		/** The zoom after the wheel: turned again until the map has zoomed in, which a busy machine may need. */
		const zoomedIn = (from: number) =>
			expect
				.poll(async () => {
					if ((await place()).zoom <= from) {
						await page.mouse.move(250, 300);
						await page.mouse.wheel(0, -400);
						await page.waitForTimeout(600);
					}
					return (await place()).zoom;
				})
				.toBeGreaterThan(from);
		const zoomIn = page.getByRole('button', { name: 'Zoom in' });

		await open({ bounds: frame });
		let start = await place();
		await moveAndZoom();
		expect((await place()).lng).not.toBeCloseTo(start.lng, 4);
		await zoomedIn(start.zoom);

		// not moved: zooming keeps the center, and the buttons are there
		await open({ bounds: frame, canPan: false });
		start = await place();
		await moveAndZoom();
		await zoomedIn(start.zoom);
		expect((await place()).lng).toBeCloseTo(start.lng, 6);
		await expect(zoomIn).toBeVisible();

		// not zoomed: no buttons for it
		await open({ bounds: frame, canZoom: false });
		start = await place();
		await moveAndZoom();
		expect((await place()).lng).not.toBeCloseTo(start.lng, 4);
		expect((await place()).zoom).toBeCloseTo(start.zoom, 6);
		await expect(zoomIn).toHaveCount(0);

		// neither: the map stays as it opened, also in a window of another size
		await open({ bounds: frame, canPan: false, canZoom: false });
		start = await place();
		await moveAndZoom();
		expect(await place()).toStrictEqual(start);
		await page.setViewportSize({ width: 500, height: 700 });
		await waitForMapIsIdle(page);
		const shown = await frameOnPage(page, frame);
		expect(shown.left).toBeGreaterThanOrEqual(0);
		expect(shown.right).toBeLessThanOrEqual(500);
		await page.setViewportSize({ width: 800, height: 600 });
	});

	await test.step('the editor does not open turned like the shared map', async () => {
		await page.setViewportSize({ width: 1280, height: 720 });
		await page.goto('about:blank');
		await page.goto('/#' + encodeState({ frame: { bounds: frame, bearing: 30 }, elements }));
		await waitForMapIsReady(page);
		expect(await camera()).toStrictEqual({ bearing: 0, pitch: 0 });
	});
});

test('a shared map keeps its frame clear of the legend', async ({ page }) => {
	// a window of the shape of the frame, so the frame would fill it, also under the legend
	await page.setViewportSize({ width: 600, height: 500 });
	const entries = ['Cafés', 'Bakeries', 'Parks', 'Museums'].map((label) => ({
		type: 'area' as const,
		style: { color: '#ff0000' },
		label
	}));
	await page.goto('/view/#' + encodeState({ frame: { bounds: frame }, elements, meta: { legend: { entries } } }));
	await waitForMapIsReady(page);
	const legend = (await page.getByRole('list', { name: 'Legend' }).boundingBox())!;
	await expect
		.poll(async () => {
			const shown = await frameOnPage(page, frame);
			const clear =
				shown.right <= legend.x ||
				shown.left >= legend.x + legend.width ||
				shown.bottom <= legend.y ||
				shown.top >= legend.y + legend.height;
			// and still completely on the map
			return clear && shown.left >= 0 && shown.top >= 0 && shown.right <= 600 && shown.bottom <= 500;
		})
		.toBe(true);
});

test('without a frame, a shared map shows its elements, a single marker not closer than zoom 15', async ({ page }) => {
	await page.goto('/view/#' + encodeState({ elements }));
	await waitForMapIsReady(page);
	const zoom = await page.evaluate(() => (window as unknown as { map: { getZoom(): number } }).map.getZoom());
	expect(zoom).toBeCloseTo(15, 1);
	const [x, y] = await project(page, [13.4, 52.5]);
	expect(x).toBeCloseTo(640, -1);
	expect(y).toBeCloseTo(360, -1);
});

test('a shared map opens where mapCamera says, which a server computes without a map', async ({ page }) => {
	const pair: MapState['elements'] = [
		{ type: 'marker', point: [13.3, 52.45] },
		{ type: 'marker', point: [13.5, 52.55] }
	];
	const maps: [string, MapState][] = [
		['a frame', { frame: { bounds: frame }, elements }],
		['elements', { elements: pair }],
		['a single marker', { elements }],
		['the whole world', { elements: [] }],
		['a turned frame', { frame: { bounds: frame, bearing: 30, pitch: 45 }, elements }],
		['turned elements', { frame: { bearing: -60, pitch: 20 }, elements: pair }],
		['zoom limits', { elements, meta: { viewer: { maxZoom: 12 } } }]
	];
	for (const [width, height] of [
		[1280, 720],
		[500, 800]
	]) {
		await page.setViewportSize({ width, height });
		for (const [name, state] of maps) {
			// a page of its own, not a new hash of the one before
			await page.goto('about:blank');
			await page.goto('/view/#' + encodeState(state));
			await waitForMapIsReady(page);
			const shown = await page.evaluate(() => {
				const { map } = window as unknown as MapWindow;
				const { lng, lat } = map.getCenter();
				return { center: [lng, lat], zoom: map.getZoom(), bearing: map.getBearing(), pitch: map.getPitch() };
			});
			const camera = mapCamera(state, { width, height });
			const label = `${name} in ${width} × ${height}`;
			expect(shown.zoom, label).toBeCloseTo(camera.zoom, 2);
			expect(shown.center[0], label).toBeCloseTo(camera.center[0], 4);
			expect(shown.center[1], label).toBeCloseTo(camera.center[1], 4);
			expect(shown.bearing, label).toBeCloseTo(camera.bearing, 6);
			expect(shown.pitch, label).toBeCloseTo(camera.pitch, 6);
		}
	}
});

test('an empty shared map without a frame shows the whole world', async ({ page }) => {
	await page.goto('/view/#' + encodeState({ elements: [] }));
	await waitForMapIsReady(page);
	const bounds = await page.evaluate(() =>
		(window as unknown as { map: { getBounds(): { toArray(): number[][] } } }).map.getBounds().toArray()
	);
	expect(bounds[1][0] - bounds[0][0]).toBeGreaterThanOrEqual(300);
});

test('the viewer shows the frame again when its size changes, until the visitor moves the map', async ({ page }) => {
	await page.setViewportSize({ width: 1000, height: 600 });
	await page.goto('/view/#' + encodeState({ frame: { bounds: frame }, elements }));
	await waitForMapIsReady(page);

	// e.g. a rotated phone: the frame fits the new, narrower width, and fills it (without the padding
	// of the map and of the frame, 10 px each on both sides)
	await page.setViewportSize({ width: 400, height: 700 });
	await expect.poll(async () => (await frameOnPage(page, frame)).right).toBeLessThanOrEqual(400 - 9);
	const shown = await frameOnPage(page, frame);
	expect(shown.left).toBeGreaterThanOrEqual(9);
	expect(shown.right - shown.left).toBeGreaterThanOrEqual(355);

	// once the visitor has moved the map, a new size keeps the view
	await page.mouse.move(200, 350);
	await page.mouse.down();
	await page.mouse.move(100, 250, { steps: 5 });
	await page.mouse.up();
	const moved = await settledPosition(page, [13.4, 52.5]);
	// the marker is left of the middle, where showing the frame again would put it
	expect(moved[0]).toBeLessThan(150);
	await page.setViewportSize({ width: 400, height: 600 });
	const after = await settledPosition(page, [13.4, 52.5]);
	expect(after[0]).toBeCloseTo(moved[0], -1);
});

test('the visible area is edited in a mode of its own, from the menu or the Map panel', async ({ page }) => {
	await page.goto('/#' + encodeState({ elements }));
	await waitForMapIsReady(page);
	await showView(page, { center: [13.4, 52.5], radius: 6000 });
	const bar = sidebar(page).getByRole('region', { name: 'Visible area' });
	const shared = sidebar(page).getByRole('region', { name: 'Map', exact: true });
	await expect(shared).toContainText('Shared maps show all elements.');

	// from the Map panel; without a frame, the panel shows the elements (a single marker has no size)
	await shared.getByRole('button', { name: 'Edit shared map…' }).click();
	await expect(bar).toContainText('The elements: 0 m × 0 m');
	await expect(page.locator('.statusbar')).toContainText('Drag the handles');

	// the current view becomes the frame
	await bar.getByRole('button', { name: 'Use current view' }).click();
	await expect(bar.getByRole('status')).toHaveText(/^[\d.,]+ km × [\d.,]+ km$/);
	await expect.poll(async () => (await storedState(page)).frame?.bounds).toBeDefined();
	await expect(bar).toContainText('Shared maps show this area completely');

	// back to the elements, and undo
	await bar.getByRole('button', { name: 'Fit to elements' }).click();
	await expect.poll(async () => (await storedState(page)).frame?.bounds).toBeUndefined();
	await expect(bar.getByRole('button', { name: 'Fit to elements' })).toBeDisabled();
	await page.getByRole('button', { name: 'Undo' }).click();
	await expect.poll(async () => (await storedState(page)).frame?.bounds).toBeDefined();

	// Escape ends it, and so does the button of the panel, after opening it from the menu
	await page.keyboard.press('Escape');
	await expect(bar).toBeHidden();
	await expect(shared).toContainText('Shared maps show the visible area that you set');
	await (await menuItem(page, 'Shared map…')).click();
	await expect(bar).toBeVisible();
	await sidebar(page).getByRole('button', { name: 'Back to the map' }).click();
	await expect(bar).toBeHidden();

	// a tool ends it too
	await (await menuItem(page, 'Shared map…')).click();
	await page.getByRole('button', { name: 'Marker', exact: true }).click();
	await expect(bar).toBeHidden();

	// and so does a new map, which starts with the panel of the map
	await (await menuItem(page, 'Shared map…')).click();
	await expect(bar).toBeVisible();
	await (await menuItem(page, 'New map')).click();
	await expect(bar).toBeHidden();
	await expect(sidebar(page).getByRole('heading', { level: 2 })).toHaveText('Map');
});

test('the rotation and the tilt of a shared map are set in the visible area mode, with a preview', async ({ page }) => {
	await page.goto('/#' + encodeState({ frame: { bounds: frame }, elements }));
	await waitForMapIsReady(page);
	await showView(page, { center: [13.4, 52.5], radius: 15000 });
	const camera = async () => {
		const { bearing, pitch } = await page.evaluate(() => {
			const { map } = window as unknown as MapWindow;
			return { bearing: map.getBearing(), pitch: map.getPitch() };
		});
		return { bearing: Math.round(bearing), pitch: Math.round(pitch) };
	};
	const stored = () => storedSharedSettings(page);
	const bar = sidebar(page).getByRole('region', { name: 'Visible area' });
	await (await menuItem(page, 'Shared map…')).click();

	await test.step('the sliders turn the map at once, and are stored', async () => {
		const rotation = sidebar(page).getByRole('spinbutton', { name: 'Rotation' });
		await rotation.fill('40');
		await rotation.press('Enter');
		await expect.poll(camera).toStrictEqual({ bearing: 40, pitch: 0 });
		const tilt = sidebar(page).getByRole('spinbutton', { name: 'Tilt' });
		await tilt.fill('50');
		await tilt.press('Enter');
		await expect.poll(camera).toStrictEqual({ bearing: 40, pitch: 50 });
		await expect.poll(stored).toStrictEqual({ bounds: frame, bearing: 40, pitch: 50 });
		// not steeper than the largest tilt
		await tilt.fill('85');
		await tilt.press('Enter');
		await expect.poll(stored).toStrictEqual({ bounds: frame, bearing: 40, pitch: 60 });
		await page.getByRole('button', { name: 'Undo' }).click();
		await expect.poll(stored).toStrictEqual({ bounds: frame, bearing: 40, pitch: 50 });
		await expect.poll(camera).toStrictEqual({ bearing: 40, pitch: 50 });
	});

	await test.step('what visitors can do: move and zoom unless switched off, rotate and tilt if switched on', async () => {
		const can = (name: string) => sidebar(page).getByRole('checkbox', { name: `Visitors can ${name}` });
		const turned = { bounds: frame, bearing: 40, pitch: 50 };
		await expect(can('pan')).toBeChecked();
		await expect(can('zoom')).toBeChecked();
		await expect(can('rotate')).not.toBeChecked();
		await expect(can('tilt')).not.toBeChecked();
		await can('pan').uncheck();
		await expect.poll(stored).toStrictEqual({ ...turned, canPan: false });
		await can('zoom').uncheck();
		await expect.poll(stored).toStrictEqual({ ...turned, canPan: false, canZoom: false });
		// one undo step each
		await page.getByRole('button', { name: 'Undo' }).click();
		await page.getByRole('button', { name: 'Undo' }).click();
		await expect.poll(stored).toStrictEqual(turned);
		await expect(can('pan')).toBeChecked();
		await can('rotate').check();
		await expect.poll(stored).toStrictEqual({ ...turned, canRotate: true });
		await can('tilt').check();
		await expect.poll(stored).toStrictEqual({ ...turned, canRotate: true, canTilt: true });
		await can('rotate').uncheck();
		await expect.poll(stored).toStrictEqual({ ...turned, canTilt: true });
	});

	await test.step('a handle moves its side on the turned map', async () => {
		const [x, y] = await project(page, [frame[2], (frame[1] + frame[3]) / 2]);
		const [tx, ty] = await project(page, [frame[2] + 0.05, (frame[1] + frame[3]) / 2]);
		await page.mouse.move(x, y);
		await page.mouse.down();
		await page.mouse.move(tx, ty, { steps: 5 });
		await page.mouse.up();
		await expect.poll(async () => (await stored())?.bounds?.[2]).toBeCloseTo(frame[2] + 0.05, 2);
		const dragged = (await stored())!.bounds!;
		expect(dragged[0]).toBeCloseTo(frame[0], 4);
		expect(dragged[1]).toBeCloseTo(frame[1], 4);
		expect(dragged[3]).toBeCloseTo(frame[3], 4);
		await page.getByRole('button', { name: 'Undo' }).click();
		await expect.poll(async () => (await stored())?.bounds).toStrictEqual(frame);
	});

	await test.step('"Use current view" takes an area around the center of the turned map', async () => {
		const center = await page.evaluate(() => (window as unknown as MapWindow).map.getCenter().toArray());
		await bar.getByRole('button', { name: 'Use current view' }).click();
		await expect.poll(async () => (await stored())?.bounds).not.toStrictEqual(frame);
		const [west, south, east, north] = (await stored())!.bounds!;
		expect((west + east) / 2).toBeCloseTo(center[0], 2);
		expect(south).toBeLessThan(center[1]);
		expect(north).toBeGreaterThan(center[1]);
		// all of it is in the window
		for (const corner of [
			[west, south],
			[east, south],
			[east, north],
			[west, north]
		] as [number, number][]) {
			const [px, py] = await project(page, corner);
			expect(px).toBeGreaterThanOrEqual(48);
			expect(px).toBeLessThanOrEqual(1280 - 250);
			expect(py).toBeGreaterThanOrEqual(44);
			expect(py).toBeLessThanOrEqual(720 - 26);
		}
	});

	await test.step('the editor is turned only in this mode', async () => {
		await sidebar(page).getByRole('button', { name: 'Back to the map' }).click();
		await expect.poll(camera).toStrictEqual({ bearing: 0, pitch: 0 });
		expect(await stored()).toMatchObject({ bearing: 40, pitch: 50, canTilt: true });
		await (await menuItem(page, 'Shared map…')).click();
		await expect.poll(camera).toStrictEqual({ bearing: 40, pitch: 50 });
		await expect(sidebar(page).getByRole('spinbutton', { name: 'Rotation' })).toHaveValue('40');
		await expect(sidebar(page).getByRole('checkbox', { name: 'Visitors can rotate' })).not.toBeChecked();
	});
});

test('the author turns the map of the editor, which has a compass that is faded while it is not turned', async ({
	page
}) => {
	await page.goto('/#' + encodeState({ frame: { bounds: frame, bearing: 40 }, elements }));
	await waitForMapIsReady(page);
	const camera = async () => {
		const { bearing, pitch } = await page.evaluate(() => {
			const { map } = window as unknown as MapWindow;
			return { bearing: map.getBearing(), pitch: map.getPitch() };
		});
		return { bearing: Math.round(bearing), pitch: Math.round(pitch) };
	};
	/** Drag with the right mouse button, which turns a map that can be turned; until it has come to rest. */
	const turn = async (dx: number, dy: number) => {
		await page.mouse.move(500, 350);
		await page.mouse.down({ button: 'right' });
		await page.mouse.move(500 + dx, 350 + dy, { steps: 5 });
		await page.mouse.up({ button: 'right' });
		await waitForMapIsIdle(page);
	};
	const compass = page.getByRole('button', { name: 'Reset rotation and tilt' });
	const bar = sidebar(page).getByRole('region', { name: 'Visible area' });
	let own = { bearing: 0, pitch: 0 };

	await test.step('the map turns, and the editor keeps it', async () => {
		// always there, so the buttons below it stay where they are
		await expect(compass).toBeVisible();
		await expect(compass).toContainClass('compass-idle');
		await turn(120, -60);
		own = await camera();
		expect(own.bearing).not.toBe(0);
		expect(own.pitch).toBeGreaterThan(0);
		await expect(compass).not.toContainClass('compass-idle');
		await expect.poll(async () => Math.round((await storedCamera(page))?.bearing ?? 0)).toBe(own.bearing);
		// how the shared map is turned is another thing
		expect((await storedState(page)).frame).toStrictEqual({ bounds: frame, bearing: 40 });
		await page.reload();
		await waitForMapIsReady(page);
		expect(await camera()).toStrictEqual(own);
	});

	await test.step('in the visible area mode, turning the map turns the shared map, then the own turn is back', async () => {
		await (await menuItem(page, 'Shared map…')).click();
		await expect.poll(camera).toStrictEqual({ bearing: 40, pitch: 0 });
		const rotation = sidebar(page).getByRole('spinbutton', { name: 'Rotation' });
		const tilt = sidebar(page).getByRole('spinbutton', { name: 'Tilt' });
		await expect(rotation).toHaveValue('40');
		// by hand: the sliders follow, in whole degrees, and the shared map is stored
		await turn(120, -60);
		const shared = await camera();
		expect(shared.bearing).not.toBe(40);
		expect(shared.pitch).toBeGreaterThan(0);
		await expect(rotation).toHaveValue(String(shared.bearing));
		await expect(tilt).toHaveValue(String(shared.pitch));
		await expect.poll(async () => (await storedState(page)).frame).toStrictEqual({ bounds: frame, ...shared });
		// "Use current view" takes the area that the turned map shows, and keeps the turn
		await bar.getByRole('button', { name: 'Use current view' }).click();
		await expect.poll(async () => (await storedState(page)).frame?.bounds).not.toStrictEqual(frame);
		expect(await storedState(page)).toMatchObject({ frame: shared });
		await page.getByRole('button', { name: 'Undo' }).click();
		// one undo step for the turn by hand
		await page.getByRole('button', { name: 'Undo' }).click();
		await expect.poll(async () => (await storedState(page)).frame).toStrictEqual({ bounds: frame, bearing: 40 });
		await expect.poll(camera).toStrictEqual({ bearing: 40, pitch: 0 });
		// the compass turns the shared map back to north at the top
		await compass.click();
		await expect.poll(async () => (await storedState(page)).frame).toStrictEqual({ bounds: frame });
		await page.getByRole('button', { name: 'Undo' }).click();
		await expect.poll(async () => (await storedState(page)).frame).toStrictEqual({ bounds: frame, bearing: 40 });

		await sidebar(page).getByRole('button', { name: 'Back to the map' }).click();
		await expect.poll(camera).toStrictEqual(own);
		expect((await storedState(page)).frame).toStrictEqual({ bounds: frame, bearing: 40 });
	});

	await test.step('the compass turns the map back', async () => {
		await compass.click();
		await expect.poll(camera).toStrictEqual({ bearing: 0, pitch: 0 });
		await expect(compass).toContainClass('compass-idle');
		await expect.poll(async () => (await storedCamera(page))?.bearing).toBeUndefined();
	});
});

test('the share dialog warns about elements outside the visible area, and edits it', async ({ page }) => {
	const outside: MapState['elements'] = [
		{ type: 'marker', point: [13.4, 52.5] },
		// partly outside
		{
			type: 'line',
			points: [
				[13.4, 52.5],
				[13.6, 52.5]
			]
		}
	];
	await page.goto('/#' + encodeState({ frame: { bounds: frame }, elements: outside }));
	await waitForMapIsReady(page);
	await page.getByRole('button', { name: /^Share/ }).click();
	const dialog = page.getByRole('dialog', { name: 'Share or embed the map' });
	await expect(dialog).toContainText('1 element is outside the visible area.');
	// the precision follows the size of the frame (about 14 × 11 km), not the camera
	await expect(dialog.getByRole('slider', { name: 'Accuracy' })).toHaveAttribute('aria-valuetext', 'High, 18 m');

	// editing the visible area, and back with the button of the panel
	await dialog.getByRole('button', { name: 'Edit shared map…' }).click();
	await expect(dialog).toBeHidden();
	await expect(sidebar(page).getByRole('region', { name: 'Visible area' })).toBeVisible();
	await sidebar(page).getByRole('button', { name: 'Back to the map' }).click();
	await expect(dialog).toBeVisible();

	// all elements instead: no warning any more
	await dialog.getByRole('button', { name: 'Fit to elements' }).click();
	await expect(dialog).not.toContainText('outside the visible area');
	await expect.poll(async () => (await storedState(page)).frame?.bounds).toBeUndefined();
});

test('the share dialog tells that an empty map without a visible area shows the whole world', async ({ page }) => {
	await page.goto('/');
	await waitForMapIsReady(page);
	await page.getByRole('button', { name: /^Share/ }).click();
	const dialog = page.getByRole('dialog', { name: 'Share or embed the map' });
	await expect(dialog).toContainText('The map is empty and has no visible area, so it shows the whole world.');
});

test('the preview of the share dialog shows the frame completely in all three aspect ratios', async ({ page }) => {
	// the preview loads three times, which may take longer than the timeout of a test (see PREVIEW_TIMEOUT)
	test.slow();
	await page.goto('/#' + encodeState({ frame: { bounds: frame }, elements }));
	await waitForMapIsReady(page);
	await page.getByRole('button', { name: /^Share/ }).click();
	const dialog = page.getByRole('dialog', { name: 'Share or embed the map' });
	/** Where the frame is in the preview, and the size of the preview, once its map is ready. */
	// Read through the editor's page, not in the frame of the preview: after the preview loads again,
	// Firefox sometimes never tells Playwright about its new page, and an evaluation there never ends.
	const inPreview = () =>
		page.evaluate(([west, south, east, north]) => {
			const iframe = document.querySelector<HTMLIFrameElement>('iframe[title=preview]');
			const preview = iframe?.contentWindow as
				| (Window & { map?: { project(p: [number, number]): { x: number; y: number } }; mapReady?: boolean })
				| null
				| undefined;
			// undefined while the preview loads again, e.g. for another aspect ratio
			if (!preview?.map || !preview.mapReady) return undefined;
			const topLeft = preview.map.project([west, north]);
			const bottomRight = preview.map.project([east, south]);
			return {
				...{ left: topLeft.x, top: topLeft.y, right: bottomRight.x, bottom: bottomRight.y },
				width: preview.innerWidth,
				height: preview.innerHeight
			};
		}, frame);
	for (const ratio of ['Horizontal', 'Square', 'Vertical']) {
		await dialog.getByRole('radio', { name: ratio }).check({ force: true });
		// the frame is inside the preview, and fills its width or its height
		await expect
			.poll(
				async () => {
					const shown = await inPreview();
					if (!shown) return false;
					const inside =
						shown.left >= 0 && shown.top >= 0 && shown.right <= shown.width && shown.bottom <= shown.height;
					const fills = shown.right - shown.left > shown.width - 50 || shown.bottom - shown.top > shown.height - 50;
					return inside && fills;
				},
				{ message: ratio, timeout: PREVIEW_TIMEOUT }
			)
			.toBe(true);
	}
});

test('dragging a handle changes the frame, one undo step per drag', async ({ page }) => {
	// a view with the whole frame, left of the sidebar
	await page.goto('/#' + encodeState({ frame: { bounds: frame }, elements }));
	await waitForMapIsReady(page);
	await showView(page, { center: [13.4, 52.5], radius: 15000 });
	await (await menuItem(page, 'Shared map…')).click();

	// the north-east corner, 80 pixels to the east and 60 to the north
	const [x, y] = await project(page, [frame[2], frame[3]]);
	await page.mouse.move(x, y);
	await page.mouse.down();
	await page.mouse.move(x + 80, y - 60, { steps: 5 });
	await page.mouse.up();
	await expect.poll(async () => (await storedState(page)).frame?.bounds?.[2]).toBeGreaterThan(frame[2]);
	const dragged = (await storedState(page)).frame!.bounds!;
	// only the dragged sides
	expect(dragged[0]).toBeCloseTo(frame[0], 4);
	expect(dragged[1]).toBeCloseTo(frame[1], 4);
	expect(dragged[3]).toBeGreaterThan(frame[3]);

	await page.getByRole('button', { name: 'Undo' }).click();
	await expect.poll(async () => (await storedState(page)).frame?.bounds).toStrictEqual(frame);
});

test('the keyboard moves the sides of the frame, one undo step per key', async ({ page }) => {
	await page.goto('/#' + encodeState({ frame: { bounds: frame }, elements }));
	await waitForMapIsReady(page);
	await showView(page, { center: [13.4, 52.5], radius: 15000 });
	await (await menuItem(page, 'Shared map…')).click();
	const size = sidebar(page).getByRole('region', { name: 'Visible area' }).getByRole('status');
	const before = await size.textContent();

	// focus on the map, which would rotate with Shift and an arrow key
	await page.locator('.maplibregl-canvas').focus();
	await page.keyboard.press('Shift+ArrowRight');
	await page.keyboard.press('Shift+ArrowRight');
	await expect(size).not.toHaveText(before!);
	await expect.poll(async () => (await storedState(page)).frame?.bounds?.[2]).toBeGreaterThan(frame[2]);
	const moved = (await storedState(page)).frame!.bounds!;
	expect(moved[0]).toBeCloseTo(frame[0], 4);
	expect(await page.evaluate(() => (window as unknown as { map: { getBearing(): number } }).map.getBearing())).toBe(0);

	// inwards again
	await page.keyboard.press('Alt+Shift+ArrowRight');
	await expect.poll(async () => (await storedState(page)).frame?.bounds?.[2]).toBeLessThan(moved[2]);

	await page.getByRole('button', { name: 'Undo' }).click();
	await expect.poll(async () => (await storedState(page)).frame?.bounds).toStrictEqual(moved);
});

test('importing a file with a frame gives a frame that covers both', async ({ page }) => {
	await page.goto('/#' + encodeState({ frame: { bounds: frame }, elements }));
	await waitForMapIsReady(page);
	const file = { type: 'FeatureCollection', features: [], frame: { bounds: [13.45, 52.5, 13.6, 52.6] } };
	const importGeoJSON = await menuItem(page, 'Import', 'GeoJSON…');
	const [chooser] = await Promise.all([page.waitForEvent('filechooser'), importGeoJSON.click()]);
	await chooser.setFiles({
		name: 'area.geojson',
		mimeType: 'application/geo+json',
		buffer: Buffer.from(JSON.stringify(file))
	});
	await expect.poll(async () => (await storedState(page)).frame?.bounds).toStrictEqual([13.3, 52.45, 13.6, 52.6]);
});

test("the editor's marks on the map have the accent of the theme", { tag: '@cross-browser' }, async ({ page }) => {
	await page.goto('/');
	await waitForMapIsReady(page);
	const [onMap, ofTheme] = await page.evaluate(() => {
		const map = (window as unknown as MapWindow).map;
		// --color-accent-line as the browser draws it, whatever the numbers of the theme are
		const context = document.createElement('canvas').getContext('2d')!;
		context.fillStyle = getComputedStyle(map.getContainer()).getPropertyValue('--color-accent-line');
		context.fillRect(0, 0, 1, 1);
		const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
		return [String(map.getPaintProperty('visible_area_border', 'line-color')), `rgba(${r}, ${g}, ${b}, 1)`];
	});
	expect(onMap).toBe(ofTheme);
	// a purple, not the black of a color that could not be read
	const [r, g, b] = /^rgba\((\d+), (\d+), (\d+), 1\)$/.exec(onMap)!.slice(1).map(Number);
	expect(b).toBeGreaterThan(g + 50);
	expect(r).toBeGreaterThan(g + 30);
});

test('visitors of a shared map can be kept in the area that it shows when it opens', async ({ page }) => {
	const place = () =>
		page.evaluate(() => {
			const { map } = window as unknown as MapWindow;
			const bounds = map.getBounds();
			return { zoom: map.getZoom(), west: bounds.getWest(), east: bounds.getEast(), south: bounds.getSouth() };
		});
	/** Drag the map far to the right, i.e. look further west. */
	const dragRight = async () => {
		await page.mouse.move(200, 300);
		await page.mouse.down();
		await page.mouse.move(700, 300, { steps: 8 });
		await page.mouse.up();
		await waitForMapIsIdle(page);
	};
	const open = async (state: MapState) => {
		await page.goto('about:blank');
		await page.goto('/view/#' + encodeState(state));
		await waitForMapIsReady(page);
	};
	await page.setViewportSize({ width: 800, height: 600 });

	// free: the map zooms out and moves away
	await open({ frame: { bounds: frame }, elements });
	let start = await place();
	// again until it does: on a busy machine the map may not take the first turn of the wheel
	await expect
		.poll(async () => {
			await page.mouse.move(400, 300);
			await page.mouse.wheel(0, 600);
			await page.waitForTimeout(600);
			return (await place()).zoom;
		})
		.toBeLessThan(start.zoom - 0.5);
	await waitForMapIsIdle(page);
	await dragRight();
	expect((await place()).west).toBeLessThan(start.west - 0.05);

	// confined: not zoomed out, not moved; zoomed in, it moves, but not beyond what it showed
	await open({ frame: { bounds: frame }, meta: { viewer: { confine: true } }, elements });
	start = await place();
	await page.mouse.move(400, 300);
	await page.mouse.wheel(0, 600);
	await waitForMapIsIdle(page);
	expect((await place()).zoom).toBeCloseTo(start.zoom, 2);
	await dragRight();
	// but for a few pixels, the padding of the map
	expect((await place()).west).toBeCloseTo(start.west, 2);
	// after a pause, so the wheel starts anew and not from where the turn before would have led
	await page.waitForTimeout(600);
	await page.mouse.move(400, 300);
	await page.mouse.wheel(0, -600);
	await expect.poll(async () => (await place()).zoom).toBeGreaterThan(start.zoom + 0.5);
	await waitForMapIsIdle(page);
	await dragRight();
	await dragRight();
	const moved = await place();
	expect(moved.west).toBeGreaterThanOrEqual(start.west - 0.005);
	expect(moved.east).toBeLessThan(start.east);

	// without a visible area, in what the elements make the map show
	await open({
		meta: { viewer: { confine: true } },
		elements: [...elements, { type: 'marker', point: [13.5, 52.55] }]
	});
	start = await place();
	await page.mouse.move(400, 300);
	await page.mouse.wheel(0, 600);
	await dragRight();
	expect((await place()).zoom).toBeCloseTo(start.zoom, 2);
	expect((await place()).west).toBeCloseTo(start.west, 2);

	// the author switches it on in the panel, and is not kept in the area himself
	await page.setViewportSize({ width: 1280, height: 720 });
	await page.goto('about:blank');
	await page.goto('/#' + encodeState({ frame: { bounds: frame }, elements }));
	await waitForMapIsReady(page);
	await (await menuItem(page, 'Shared map…')).click();
	await sidebar(page).getByRole('checkbox', { name: 'Visitors stay in the area' }).check();
	await expect.poll(() => storedSharedSettings(page)).toStrictEqual({ bounds: frame, confine: true });
	await waitForMapIsIdle(page);
	const before = await place();
	await page.mouse.move(500, 350);
	await page.mouse.wheel(0, 600);
	await expect.poll(async () => (await place()).zoom).toBeLessThan(before.zoom - 0.5);
});

test('the zoom of visitors of a shared map can be limited', async ({ page }) => {
	const zoom = () => page.evaluate(() => (window as unknown as MapWindow).map.getZoom());
	const stored = () => storedSharedSettings(page);
	const wheel = async (delta: number) => {
		await page.waitForTimeout(600);
		await page.mouse.move(400, 300);
		await page.mouse.wheel(0, delta);
		await page.waitForTimeout(800);
		await waitForMapIsIdle(page);
	};

	// the viewer: the map of a frame of about 14 × 11 km opens at a zoom of about 11
	await page.setViewportSize({ width: 800, height: 600 });
	await page.goto(
		'/view/#' + encodeState({ frame: { bounds: frame }, meta: { viewer: { minZoom: 10.5, maxZoom: 12 } }, elements })
	);
	await waitForMapIsReady(page);
	const start = await zoom();
	expect(start).toBeGreaterThan(10.5);
	expect(start).toBeLessThan(12);
	// with the wheel, and whatever else zooms the map
	await wheel(-2000);
	expect(await zoom()).toBe(12);
	await page.evaluate(() => (window as unknown as MapWindow).map.jumpTo({ zoom: 20 }));
	expect(await zoom()).toBe(12);
	await page.evaluate(() => (window as unknown as MapWindow).map.jumpTo({ zoom: 2 }));
	expect(await zoom()).toBe(10.5);

	// the panel: a new limit is the zoom of the map now, in steps of 0.5; one undo step each
	await page.setViewportSize({ width: 1280, height: 720 });
	await page.goto('about:blank');
	await page.goto('/#' + encodeState({ frame: { bounds: frame }, elements }));
	await waitForMapIsReady(page);
	await showView(page, { center: [13.4, 52.5], radius: 15000 });
	await (await menuItem(page, 'Shared map…')).click();
	const now = Math.round((await zoom()) * 2) / 2;
	const limitIn = sidebar(page).getByRole('checkbox', { name: 'Limit zooming in' });
	const limitOut = sidebar(page).getByRole('checkbox', { name: 'Limit zooming out' });
	await limitIn.check();
	await expect.poll(stored).toStrictEqual({ bounds: frame, maxZoom: now });
	const level = sidebar(page).getByRole('spinbutton', { name: 'Zoom level' });
	await level.fill('14');
	await level.press('Enter');
	await expect.poll(stored).toStrictEqual({ bounds: frame, maxZoom: 14 });
	// the least zoom is not above the largest one
	await limitOut.check();
	await expect.poll(stored).toStrictEqual({ bounds: frame, minZoom: now, maxZoom: 14 });
	await level.first().fill('16');
	await level.first().press('Enter');
	await expect.poll(stored).toStrictEqual({ bounds: frame, minZoom: 16, maxZoom: 16 });
	await page.getByRole('button', { name: 'Undo' }).click();
	await expect.poll(stored).toStrictEqual({ bounds: frame, minZoom: now, maxZoom: 14 });
	// visitors who stay in the area need no least zoom: it is off, and kept for later
	await sidebar(page).getByRole('checkbox', { name: 'Visitors stay in the area' }).check();
	await expect(limitOut).toBeDisabled();
	await expect(limitOut).not.toBeChecked();
	// the author is not limited
	await wheel(3000);
	expect(await zoom()).toBeLessThan(now - 1);
});

test('an embedded map leaves the wheel to the page around it, unless its author sets it free', async ({ page }) => {
	const mapOf = (scope: Page | FrameLocator) => scope.locator('.maplibregl-canvas');
	const zoomOf = (target: Page | Frame) => target.evaluate(() => (window as unknown as MapWindow).map.getZoom());
	/** The viewer in a page that embeds it, which is higher than the window, so it scrolls. */
	const embed = async (state: MapState) => {
		await page.goto('about:blank');
		await page.goto('/view/#' + encodeState({ elements: [] }));
		const src = new URL('/view/#' + encodeState(state), page.url()).href;
		await page.setContent(
			`<body style="margin:0;height:3000px"><iframe src="${src}" style="width:700px;height:500px;border:0"></iframe></body>`
		);
		// the map of the frame: the window of the page around it is still the one of the viewer before,
		// which says that its map is ready
		const inner = page.frames().find((frame) => frame !== page.mainFrame())!;
		await expect
			.poll(
				() => inner.evaluate(() => (window as unknown as { mapReady?: boolean }).mapReady === true).catch(() => false), // while the frame loads
				{ timeout: 30_000 }
			)
			.toBe(true);
		return inner;
	};
	await page.setViewportSize({ width: 800, height: 600 });

	// a map in a window of its own has no page around it: the wheel zooms it
	await page.goto('/view/#' + encodeState({ frame: { bounds: frame }, elements }));
	await waitForMapIsReady(page);
	const alone = await zoomOf(page);
	await page.mouse.move(400, 300);
	await page.mouse.wheel(0, -600);
	await expect.poll(() => zoomOf(page)).toBeGreaterThan(alone + 0.5);

	// embedded: the wheel alone does not zoom, and the map says what does
	let inner = await embed({ frame: { bounds: frame }, elements });
	const start = await zoomOf(inner);
	await page.mouse.move(350, 250);
	await page.mouse.wheel(0, -600);
	const hint = page.frameLocator('iframe').locator('.maplibregl-cooperative-gesture-screen');
	await expect(hint).toHaveClass(/maplibregl-show/);
	expect(await zoomOf(inner)).toBe(start);
	// with Ctrl it does, or with ⌘ where the browser says that it is on a Mac
	const modifier = (await page.evaluate(() => navigator.userAgent.includes('Mac'))) ? 'Meta' : 'Control';
	await expect(mapOf(page.frameLocator('iframe'))).toBeVisible();
	// after a pause, so the wheel starts anew
	await expect
		.poll(async () => {
			await page.waitForTimeout(700);
			await page.keyboard.down(modifier);
			await page.mouse.wheel(0, -600);
			await page.keyboard.up(modifier);
			await page.waitForTimeout(700);
			return zoomOf(inner);
		})
		.toBeGreaterThan(start + 0.5);

	// set free by its author: the wheel zooms the embedded map
	inner = await embed({ frame: { bounds: frame }, meta: { viewer: { scrollZoom: 'free' } }, elements });
	const free = await zoomOf(inner);
	await page.mouse.move(350, 250);
	await page.mouse.wheel(0, -600);
	await expect.poll(() => zoomOf(inner)).toBeGreaterThan(free + 0.5);

	// The share dialog, with the embed code: on unless switched off, which is kept with the map. Its
	// preview is embedded, and follows.
	await page.setViewportSize({ width: 1280, height: 720 });
	await page.goto('about:blank');
	await page.goto('/#' + encodeState({ frame: { bounds: frame }, elements }));
	await waitForMapIsReady(page);
	await page.getByRole('button', { name: /^Share/ }).click();
	const option = page.getByRole('dialog').getByRole('checkbox', { name: 'Scrolling the page does not zoom the map' });
	await expect(option).toBeChecked();
	await option.uncheck();
	await expect.poll(() => storedSharedSettings(page)).toStrictEqual({ bounds: frame, scrollZoom: 'free' });
	const link = await page.getByRole('dialog').getByLabel('Link', { exact: true }).inputValue();
	// in the link too, which is what the embed code embeds
	expect(decodeState(new URL(link).hash.slice(1)).meta?.viewer?.scrollZoom).toBe('free');
	await page.keyboard.press('Escape');
	await page.getByRole('button', { name: 'Undo' }).click();
	await expect.poll(() => storedSharedSettings(page)).toStrictEqual({ bounds: frame });
	await page.getByRole('button', { name: /^Share/ }).click();
	await expect(option).toBeChecked();
});
