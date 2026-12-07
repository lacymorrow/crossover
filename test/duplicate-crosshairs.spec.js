const { expect, test } = require( '@playwright/test' )
const { closeApp, startApp, wait, delays } = require( './helpers.js' )
const {
	MAIN_DIR,
	RIGHT_MOUSE_BUTTON,
	UIOHOOK,
	configure,
	displays,
	emit,
	setDuplicateCount,
	stubAccessibility,
	tilts,
	widths,
} = require( './crosshair-helpers.js' )

// Alt is a single modifier, which is all the hide/tilt keybinds accept.
const ALT_KEYCODE = 56

const CROSSHAIR_SIZE = 80
const ADS_SIZE = 50
const TILT_ANGLE = 15

// Follow Mouse geometry (#564). Well inside a 1920x1080 display with the
// 208x130 crosshair window, so nothing here is clamped on screen.
const ARRANGED_MAIN = { x: 600, y: 400 }
const ARRANGED_OFFSETS = [ { dx: 120, dy: -80 }, { dx: -200, dy: 40 } ]
const CURSOR = { x: 1000, y: 700 }

// Regression tests for #560 and #561: the hide hotkey, Hide on keypress, ADS
// resize and tilt all wrote to windows.win only, so a duplicate crosshair
// stayed on screen and stayed its original size while the main one reacted.
test.describe( 'Crosshair actions reach duplicate crosshairs', () => {

	let electronApp

	test.beforeAll( async () => {

		test.setTimeout( 120_000 )
		const app = await startApp()
		electronApp = app.electronApp

		await stubAccessibility( electronApp )

	} )

	test.afterAll( async () => closeApp() )

	// Toggles hide through the same function the Ctrl+Shift+Alt+H action calls.
	const toggleHide = async () => {

		await electronApp.evaluate( async ( _electron, { mainDir } ) => {

			const windows = process.mainModule.require( `${mainDir}/windows.js` )
			windows.showHideWindow()

		}, { mainDir: MAIN_DIR } )

		await wait( delays.short )

		return displays( electronApp )

	}

	const holdKey = async read => {

		await emit( electronApp, 'keydown', { keycode: ALT_KEYCODE } )
		await wait( delays.short )
		const held = await read( electronApp )
		await emit( electronApp, 'keyup', { keycode: ALT_KEYCODE } )
		await wait( delays.short )

		return { held, released: await read( electronApp ) }

	}

	const holdRightMouse = async read => {

		await emit( electronApp, 'mousedown', { button: RIGHT_MOUSE_BUTTON } )
		await wait( delays.short )
		const held = await read( electronApp )
		await emit( electronApp, 'mouseup', { button: RIGHT_MOUSE_BUTTON } )
		await wait( delays.short )

		return { held, released: await read( electronApp ) }

	}

	// Window geometry lives in the main process, so this reads getBounds rather
	// than computed style. Main first, then duplicates - same order as displays().
	const crosshairBounds = async () => electronApp.evaluate( async ( _electron, { mainDir } ) => {

		const windows = process.mainModule.require( `${mainDir}/windows.js` )

		return [ windows.win, ...windows.shadowWindows ]
			.filter( win => win && !win.isDestroyed() )
			.map( win => win.getBounds() )

	}, { mainDir: MAIN_DIR } )

	// Arranges the crosshairs by hand while unlocked, the way the arrow-key
	// actions do (windows.moveWindow moves one window at a time), so the offsets
	// under test are a real user arrangement and not the 40px diagonal a fresh
	// duplicate is born on.
	const arrangeCrosshairs = async ( main, offsets ) => electronApp.evaluate( async ( _electron, { mainDir, main, offsets } ) => {

		const crossover = process.mainModule.require( `${mainDir}/crossover.js` )
		const windows = process.mainModule.require( `${mainDir}/windows.js` )

		crossover.toggleWindowLock( false )

		windows.win.setBounds( main )

		for ( const [ index, shadow ] of [ ...windows.shadowWindows ].entries() ) {

			shadow.setBounds( { x: main.x + offsets[index].dx, y: main.y + offsets[index].dy } )

		}

	}, { mainDir: MAIN_DIR, main, offsets } )

	// Locking is what registers the Follow Mouse listener, and therefore what
	// measures the offsets, so it has to happen after the arrangement.
	const lock = async () => electronApp.evaluate( async ( _electron, { mainDir } ) => {

		const crossover = process.mainModule.require( `${mainDir}/crossover.js` )

		crossover.toggleWindowLock( true )

	}, { mainDir: MAIN_DIR } )

	// Offset of every duplicate from the main crosshair.
	const offsetsFrom = ( [ main, ...duplicates ] ) => duplicates.map( bounds => ( { dx: bounds.x - main.x, dy: bounds.y - main.y } ) )

	test( 'Hide hotkey hides every crosshair, and shows them all again', async () => {

		test.setTimeout( 60_000 )

		await configure( electronApp, {
			'crosshair.size': CROSSHAIR_SIZE,
			'actions.hideOnKey': '',
			'actions.hideOnMouse': '-1',
			'actions.resizeOnADS': 'off',
			'actions.tiltEnable': [],
		} )

		expect( await setDuplicateCount( electronApp, 1 ) ).toBe( 1 )

		expect( await toggleHide() ).toEqual( [ 'none', 'none' ] )
		expect( await toggleHide() ).toEqual( [ 'block', 'block' ] )

	} )

	test( 'Hide on keypress hides every crosshair', async () => {

		test.setTimeout( 60_000 )

		await configure( electronApp, {
			'crosshair.size': CROSSHAIR_SIZE,
			'actions.hideOnKey': 'Alt',
			// The default, but a profile that has been switched to 'press' keeps the
			// crosshair hidden until an ADS click, which is not what this test reads.
			'actions.hideOnKeyMode': 'hold',
			'actions.hideOnMouse': '-1',
			'actions.resizeOnADS': 'off',
			'actions.tiltEnable': [],
		} )

		expect( await setDuplicateCount( electronApp, 1 ) ).toBe( 1 )

		const { held, released } = await holdKey( displays )

		expect( held ).toEqual( [ 'none', 'none' ] )
		expect( released ).toEqual( [ 'block', 'block' ] )

	} )

	// 'press' is the third hideOnKeyMode: it hides on the press and leaves the
	// crosshair hidden until the next ADS click, so you can drop into
	// first-person without holding a key down. It shares the hide path with
	// 'hold', but the reveal is a mousedown listener of its own, and a reveal
	// that reached windows.win only is exactly the #560/#561 bug this file
	// exists to catch.
	test( 'Hide on keypress in press mode hides every crosshair until the next ADS click', async () => {

		test.setTimeout( 60_000 )

		await configure( electronApp, {
			'crosshair.size': CROSSHAIR_SIZE,
			'actions.hideOnKey': 'Alt',
			'actions.hideOnKeyMode': 'press',
			// -1 leaves Hide on ADS unregistered, so the right button only ever
			// means "reveal" here. It is also what makes press mode fall back to
			// the right button: a real hideOnMouse button would become the reveal.
			'actions.hideOnMouse': '-1',
			'actions.resizeOnADS': 'off',
			'actions.tiltEnable': [],
		} )

		expect( await setDuplicateCount( electronApp, 1 ) ).toBe( 1 )

		const { held, released } = await holdKey( displays )

		expect( held ).toEqual( [ 'none', 'none' ] )
		// The whole difference from 'hold': letting the key up changes nothing.
		expect( released ).toEqual( [ 'none', 'none' ] )

		await emit( electronApp, 'mousedown', { button: RIGHT_MOUSE_BUTTON } )
		await wait( delays.short )

		expect( await displays( electronApp ) ).toEqual( [ 'block', 'block' ] )

		await emit( electronApp, 'mouseup', { button: RIGHT_MOUSE_BUTTON } )

	} )

	test( 'ADS resize resizes every crosshair', async () => {

		test.setTimeout( 60_000 )

		await configure( electronApp, {
			'crosshair.size': CROSSHAIR_SIZE,
			'actions.ADSSize': ADS_SIZE,
			'actions.hideOnKey': '',
			'actions.hideOnMouse': '-1',
			'actions.resizeOnADS': 'hold',
			'actions.tiltEnable': [],
		} )

		expect( await setDuplicateCount( electronApp, 1 ) ).toBe( 1 )

		const { held, released } = await holdRightMouse( widths )

		expect( held ).toEqual( [ `${ADS_SIZE}px`, `${ADS_SIZE}px` ] )
		expect( released ).toEqual( [ `${CROSSHAIR_SIZE}px`, `${CROSSHAIR_SIZE}px` ] )

	} )

	test( 'Tilt tilts every crosshair', async () => {

		test.setTimeout( 60_000 )

		await configure( electronApp, {
			'crosshair.size': CROSSHAIR_SIZE,
			'actions.hideOnKey': '',
			'actions.hideOnMouse': '-1',
			'actions.resizeOnADS': 'off',
			'actions.tiltEnable': [ 'tiltEnable' ],
			'actions.tiltToggle': [],
			'actions.tiltAngle': TILT_ANGLE,
			'actions.tiltLeft': '',
			'actions.tiltRight': 'Alt',
		} )

		expect( await setDuplicateCount( electronApp, 1 ) ).toBe( 1 )

		const { held, released } = await holdKey( tilts )

		expect( held ).toEqual( [ `${TILT_ANGLE}deg`, `${TILT_ANGLE}deg` ] )
		expect( released ).toEqual( [ '0deg', '0deg' ] )

	} )

	test( 'A lone crosshair still hides and resizes on its own', async () => {

		test.setTimeout( 60_000 )

		await configure( electronApp, {
			'crosshair.size': CROSSHAIR_SIZE,
			'actions.ADSSize': ADS_SIZE,
			'actions.hideOnKey': '',
			'actions.hideOnMouse': '-1',
			'actions.resizeOnADS': 'hold',
			'actions.tiltEnable': [],
		} )

		expect( await setDuplicateCount( electronApp, 0 ) ).toBe( 0 )

		expect( await toggleHide() ).toEqual( [ 'none' ] )
		expect( await toggleHide() ).toEqual( [ 'block' ] )

		const { held, released } = await holdRightMouse( widths )

		expect( held ).toEqual( [ `${ADS_SIZE}px` ] )
		expect( released ).toEqual( [ `${CROSSHAIR_SIZE}px` ] )

	} )

	// Regression test for #564. Follow Mouse moved windows.win only, so the main
	// crosshair tracked the cursor and every duplicate sat still. Position is not
	// an appearance property: the fix moves the group and keeps the spread, it
	// does not stack every crosshair on the cursor, because that would cancel the
	// feature the duplicates exist for.
	test( 'Follow Mouse moves every crosshair and keeps the duplicates arranged', async () => {

		test.setTimeout( 60_000 )

		await configure( electronApp, {
			'crosshair.size': CROSSHAIR_SIZE,
			'actions.followMouse': [ 'followMouse' ],
			'actions.hideOnKey': '',
			'actions.hideOnMouse': '-1',
			'actions.resizeOnADS': 'off',
			'actions.tiltEnable': [],
		} )

		expect( await setDuplicateCount( electronApp, 2 ) ).toBe( 2 )

		await arrangeCrosshairs( ARRANGED_MAIN, ARRANGED_OFFSETS )
		await wait( delays.short )

		// The arrangement is the premise of the rest of the test: if it did not
		// land, a passing offset check below would be reading the wrong thing.
		const arranged = await crosshairBounds()
		expect( arranged ).toHaveLength( 3 )
		expect( offsetsFrom( arranged ) ).toEqual( ARRANGED_OFFSETS )

		await lock()
		await wait( delays.short )

		await emit( electronApp, 'mousemove', CURSOR )
		await wait( delays.short )

		const moved = await crosshairBounds()
		const [ main, ...duplicates ] = moved

		// The main crosshair centers on the cursor, as it always did.
		expect( main.x ).toBe( CURSOR.x - Math.round( main.width / 2 ) )
		expect( main.y ).toBe( CURSOR.y - Math.round( main.height / 2 ) )

		// Every duplicate travelled with it, keeping the offset it was arranged
		// at. Before the fix these were still sitting at ARRANGED_MAIN + offset.
		expect( duplicates.map( bounds => bounds.x ) ).not.toEqual( arranged.slice( 1 ).map( bounds => bounds.x ) )
		expect( offsetsFrom( moved ) ).toEqual( ARRANGED_OFFSETS )

		// Leave Follow Mouse off so this test cannot change what a later one reads.
		await configure( electronApp, { 'actions.followMouse': [] } )

	} )

	// LAC-10139: locking runs followMouse once per crosshair window. With
	// permission not yet granted each call used to park on the prompt after
	// every unregister had already run, so granting it registered N+1 listeners
	// (each moving every window) and showed N+1 prompts.
	test( 'Follow Mouse registers one listener when accessibility is granted mid-lock', async () => {

		test.setTimeout( 60_000 )

		await configure( electronApp, {
			'actions.followMouse': [],
			'actions.hideOnKey': '',
			'actions.hideOnMouse': '-1',
			'actions.resizeOnADS': 'off',
			'actions.tiltEnable': [],
		} )
		expect( await setDuplicateCount( electronApp, 2 ) ).toBe( 2 )

		const counts = await electronApp.evaluate( async ( _electron, { mainDir, uiohookPath } ) => {

			const accessibility = process.mainModule.require( `${mainDir}/accessibility.js` )
			const preferences = process.mainModule.require( `${mainDir}/preferences.js` ).init()
			const crossover = process.mainModule.require( `${mainDir}/crossover.js` )
			const { uIOhook } = process.mainModule.require( uiohookPath )

			const original = {
				check: accessibility.checkAccessibilityPermissions,
				request: accessibility.requestAccessibilityPermissions,
				notify: accessibility.showAccessibilityDisabledNotification,
			}

			// One grant answers every pending request, as the real prompt does:
			// the user clicks once and every waiter sees permission.
			let grant
			const granted = new Promise( resolve => {

				grant = resolve

			} )
			let requests = 0
			let notifications = 0
			accessibility.checkAccessibilityPermissions = () => false
			accessibility.requestAccessibilityPermissions = async () => {

				requests++

				return granted

			}

			accessibility.showAccessibilityDisabledNotification = () => {

				notifications++

			}

			try {

				crossover.toggleWindowLock( false )
				preferences.value( 'actions.followMouse', [ 'followMouse' ] )
				crossover.toggleWindowLock( true )

				// Every followMouse call is now parked on the prompt.
				await new Promise( resolve => {

					setTimeout( resolve, 200 )

				} )
				grant( true )
				await new Promise( resolve => {

					setTimeout( resolve, 200 )

				} )

				return {
					mousemove: uIOhook.listenerCount( 'mousemove' ),
					input: uIOhook.listenerCount( 'input' ),
					requests,
					notifications,
				}

			} finally {

				accessibility.checkAccessibilityPermissions = original.check
				accessibility.requestAccessibilityPermissions = original.request
				accessibility.showAccessibilityDisabledNotification = original.notify

			}

		}, { mainDir: MAIN_DIR, uiohookPath: UIOHOOK } )

		// Before the fix: 3, 3, 3, 3.
		expect( counts ).toEqual( { mousemove: 1, input: 1, requests: 1, notifications: 1 } )

		await stubAccessibility( electronApp )
		await configure( electronApp, { 'actions.followMouse': [] } )

	} )

} )
