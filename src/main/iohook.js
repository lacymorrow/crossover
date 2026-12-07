const log = require( './log.js' )
const notification = require( './notification' )
const { checkboxTrue } = require( '../config/utils.js' )
const preferences = require( './preferences' ).init()
const set = require( './set.js' )
const windows = require( './windows.js' )
const accessibility = require( './accessibility.js' )

let uIOhook
let UiohookKey = {}
let iohookLoadError = null

try {

	( { uIOhook, UiohookKey } = require( 'uiohook-napi' ) )

} catch ( error ) {

	iohookLoadError = error
	log.error( 'Failed to load uiohook-napi native module', error )

}

const getIOHookHint = () => {

	if ( process.platform === 'linux' ) {

		return 'Install the libxkbcommon-x11-0 package (sudo apt install libxkbcommon-x11-0) and restart CrossOver.'

	}

	if ( process.platform === 'win32' ) {

		return 'Repair or reinstall CrossOver to restore the input hook.'

	}

	return 'Reinstall CrossOver or run npm rebuild uiohook-napi.'

}

let iohookNotificationShown = false

const ensureIOHookAvailable = action => {

	if ( uIOhook ) {

		return true

	}

	log.error( `Skipping "${action}" because the input hook failed to load.`, iohookLoadError )

	if ( !iohookNotificationShown ) {

		notification( {
			title: 'Input controls unavailable',
			body: `CrossOver could not load the system hook module required for ${action}. ${getIOHookHint()}`,
		} )
		iohookNotificationShown = true

	}

	return false

}

// Right mouse button (MOUSE_BUTTON2 = 2 in uiohook-napi)
const RIGHT_MOUSE_BUTTON = 2

// Keep track of registered shortcuts to remove them later
const registeredShortcuts = []

// Follow Mouse awaits the accessibility prompt before it registers anything,
// and locking runs unregisterIOHook + followMouse once per crosshair window.
// With N duplicates and permission not yet granted, all N+1 calls would park
// on the prompt after every unregister had already run, then all register when
// the user grants it: N+1 listeners, each moving every window (LAC-10139).
// Bumping this on every followMouse and every unregister lets a call that
// resumes after the await see it was superseded and return.
let followMouseGeneration = 0

// One prompt (and one notification) per lock, however many windows ask.
let pendingAccessibilityRequest = null

// Set when the keyboard hide key is what put the crosshair away, so unlocking
// can't leave the user staring at an empty screen hunting for their crosshair.
let hiddenByKey = false

// Crosshair appearance has to change on every crosshair window, not just the
// main one. Duplicates (shadow windows) are crosshairs too, so hiding only
// windows.win left them on screen while ADS-ing (#536, #539).
const setCrosshairProperties = properties => {

	windows.each( win => set.rendererProperties( properties, win ) )

}

const unregisterIOHook = () => {

	// Reset any changes to the crosshair
	const opacity = ( () => {

		const v = Number.parseInt( preferences.value( 'crosshair.opacity' ), 10 )

		return Number.isFinite( v ) ? v / 100 : 1 // default to fully opaque

	} )()
	const oldCrosshairSize = Number.parseInt( preferences.value( 'crosshair.size' ), 10 )

	// If smaller/tilted; move to actual size
	setCrosshairProperties( {
		'--crosshair-opacity': opacity.toString(),
		'--crosshair-width': `${oldCrosshairSize}px`,
		'--crosshair-height': `${oldCrosshairSize}px`,
		'--tilt-angle': '0deg',
	} )

	// Unlocking shouldn't leave the crosshair invisible because the hide key was
	// still down (or latched) at the time.
	if ( hiddenByKey ) {

		windows.showWindow()
		hiddenByKey = false

	}

	// Reset any changes to the prefs
	preferences.value( 'hidden.tilted', false )
	preferences.value( 'hidden.ADShidden', false )
	preferences.value( 'hidden.ADSed', false )

	// Stop and remove all listeners
	if ( uIOhook ) {

		uIOhook.stop()
		registeredShortcuts.forEach( ( { event, listener } ) => {

			uIOhook.off( event, listener )

		} )

	}

	registeredShortcuts.length = 0 // Clear the array

	// Anything still waiting on the accessibility prompt belongs to the
	// registration that was just torn down.
	followMouseGeneration++

}

const registerShortcut = ( keys, keyDownCallback, keyUpCallback ) => {

	if ( !ensureIOHookAvailable( 'registering shortcuts' ) ) {

		return

	}

	const pressed = new Set()
	const keyCodes = keys.map( key => UiohookKey[key] || key )

	const keyDownListener = e => {

		if ( keyCodes.includes( e.keycode ) ) {

			// The OS repeats keydown for as long as a key is held. Fire only on
			// the press that completes the combo and stay latched until release,
			// or a toggle flips several times per press.
			const wasComplete = pressed.size === keyCodes.length

			pressed.add( e.keycode )

			if ( !wasComplete && pressed.size === keyCodes.length ) {

				keyDownCallback( e )

			}

		}

	}

	uIOhook.on( 'keydown', keyDownListener )
	registeredShortcuts.push( { event: 'keydown', listener: keyDownListener } )

	// Listen for keyup even with no callback: releasing the key is what arms the
	// latch above for the next press.
	const keyUpListener = e => {

		if ( keyCodes.includes( e.keycode ) ) {

			if ( keyUpCallback && pressed.size === keyCodes.length ) {

				keyUpCallback( e )

			}

			pressed.delete( e.keycode )

		}

	}

	uIOhook.on( 'keyup', keyUpListener )
	registeredShortcuts.push( { event: 'keyup', listener: keyUpListener } )

}

const followMouse = async () => {

	if ( !ensureIOHookAvailable( 'Follow Mouse' ) ) {

		return

	}

	const generation = ++followMouseGeneration

	// Check accessibility permissions before starting
	if ( !accessibility.checkAccessibilityPermissions() ) {

		log.warn( 'Mouse follow requires accessibility permissions' )

		if ( !pendingAccessibilityRequest ) {

			// Show user-friendly notification instead of crashing
			accessibility.showAccessibilityDisabledNotification()

			// Try to request permissions
			pendingAccessibilityRequest = Promise.resolve( accessibility.requestAccessibilityPermissions() )
				.finally( () => {

					pendingAccessibilityRequest = null

				} )

		}

		const granted = await pendingAccessibilityRequest

		// A later followMouse or unregisterIOHook ran while we waited; it owns
		// the listener now.
		if ( generation !== followMouseGeneration ) {

			return

		}

		if ( !granted ) {

			log.info( 'Mouse follow disabled - accessibility permissions not granted' )

			return

		}

	}

	const { width, height, x: originX, y: originY } = windows.win.getBounds()
	log.info( 'Setting: Mouse Follow' )

	// Duplicates are crosshairs too, so Follow Mouse has to move them as well
	// (#564). Position is the one property that must NOT be made identical,
	// though: appearance fan-out (#536, #539, #560) writes the same value to
	// every window, but stacking every crosshair on the cursor would cancel the
	// reason someone made duplicates. So the main crosshair goes on the cursor
	// and the duplicates travel with it, keeping the spread they already have.
	//
	// The offsets are measured, not derived from `index * SHADOW_WINDOW_OFFSET`.
	// That constant is only the position a duplicate is *born* at: the arrow-key
	// actions move one window at a time (windows.moveWindow targets
	// getActiveWindow()), so a user arranges duplicates wherever they want, and
	// computing the offsets would snap that arrangement onto a synthetic 40px
	// diagonal - a worse bug than the one being fixed.
	//
	// Measuring once here is enough, and keeps the hot path free of getBounds:
	// duplicates can only be created or closed while unlocked
	// (crossover.initShadowWindow returns early when locked, and lockWindow
	// clears `closable`), and locking is what registers this listener, so the
	// set cannot change under it.
	const offsets = []
	for ( const shadow of windows.shadowWindows ) {

		const bounds = shadow.getBounds()

		offsets.push( { shadow, dx: bounds.x - originX, dy: bounds.y - originY } )

	}

	const listener = event => {

		if ( !windows.win || windows.win.isDestroyed() ) {

			return

		}

		const x = event.x - Math.round( width / 2 )
		const y = event.y - Math.round( height / 2 )

		windows.win.setBounds( { x, y } )

		for ( const { shadow, dx, dy } of offsets ) {

			// A quit in flight can destroy a duplicate while events are still
			// arriving; setBounds on a destroyed window throws from inside the
			// hook callback.
			if ( !shadow.isDestroyed() ) {

				shadow.setBounds( { x: x + dx, y: y + dy } )

			}

		}

	}

	// uiohook-napi has no named event for drag motion (libuiohook
	// EVENT_MOUSE_DRAGGED, type 10): mousemove goes silent while a mouse
	// button is held. Drags only surface on the raw "input" event, so
	// listen there too or the crosshair freezes during click-hold (#541).
	const EVENT_MOUSE_DRAGGED = 10
	const dragListener = event => {

		if ( event.type === EVENT_MOUSE_DRAGGED ) {

			listener( event )

		}

	}

	try {

		uIOhook.on( 'mousemove', listener )
		registeredShortcuts.push( { event: 'mousemove', listener } )
		uIOhook.on( 'input', dragListener )
		registeredShortcuts.push( { event: 'input', listener: dragListener } )
		uIOhook.start()

	} catch ( error ) {

		log.error( 'Failed to start mouse follow:', error )

		// If we get the accessibility error, handle it gracefully
		if ( error.message && error.message.includes( 'Accessibility API is disabled' ) ) {

			accessibility.showAccessibilityDisabledNotification()

		}

	}

}

const hideOnMouse = async () => {

	if ( !ensureIOHookAvailable( 'Hide on Mouse' ) ) {

		return

	}

	// Check accessibility permissions before starting
	if ( !accessibility.checkAccessibilityPermissions() ) {

		log.warn( 'Hide on mouse requires accessibility permissions' )
		accessibility.showAccessibilityDisabledNotification()

		return

	}

	const opacity = Number.parseInt( preferences.value( 'crosshair.opacity' ), 10 ) / 100
	const mouseButton = Number.parseInt( preferences.value( 'actions.hideOnMouse' ), 10 )
	const hideOnMouseToggle = checkboxTrue( preferences.value( 'actions.hideOnMouseToggle' ), 'hideOnMouseToggle' )
	const showOnMouseInvert = checkboxTrue( preferences.value( 'actions.showOnMouseInvert' ), 'showOnMouseInvert' )

	log.info( 'Setting: Hide on Mouse ' + ( hideOnMouseToggle ? 'toggle' : 'hold' ) + ( showOnMouseInvert ? ' (inverted: show on ADS)' : '' ) )

	// In inverted mode the crosshair starts hidden; the button reveals it.
	if ( showOnMouseInvert ) {

		setCrosshairProperties( { '--crosshair-opacity': '0' } )

	}

	if ( hideOnMouseToggle ) {

		const listener = event => {

			const hidden = preferences.value( 'hidden.ADShidden' )
			if ( event.button === mouseButton ) {

				const nextHidden = !hidden

				// In inverted mode, "hidden" state maps to visible (opposite of normal)
				const showOpacity = showOnMouseInvert ? ( nextHidden ? opacity.toString() : '0' ) : ( nextHidden ? '0' : opacity.toString() )

				setCrosshairProperties( { '--crosshair-opacity': showOpacity } )
				preferences.value( 'hidden.ADShidden', nextHidden )

			}

		}

		uIOhook.on( 'mousedown', listener )
		registeredShortcuts.push( { event: 'mousedown', listener } )

	} else {

		const mouseDownListener = event => {

			if ( event.button === mouseButton ) {

				// Normal: hide on press. Inverted: show on press.
				setCrosshairProperties( { '--crosshair-opacity': showOnMouseInvert ? opacity.toString() : '0' } )

			}

		}

		uIOhook.on( 'mousedown', mouseDownListener )
		registeredShortcuts.push( { event: 'mousedown', listener: mouseDownListener } )

		const mouseUpListener = event => {

			if ( event.button === mouseButton ) {

				// Normal: show on release. Inverted: hide on release.
				setCrosshairProperties( { '--crosshair-opacity': showOnMouseInvert ? '0' : opacity.toString() } )

			}

		}

		uIOhook.on( 'mouseup', mouseUpListener )
		registeredShortcuts.push( { event: 'mouseup', listener: mouseUpListener } )

	}

	uIOhook.start()

}

const hideOnKey = async () => {

	if ( !ensureIOHookAvailable( 'Hide on Key' ) ) {

		return

	}

	// Check accessibility permissions before starting
	if ( !accessibility.checkAccessibilityPermissions() ) {

		log.warn( 'Hide on key requires accessibility permissions' )
		accessibility.showAccessibilityDisabledNotification()

		return

	}

	const key = preferences.value( 'actions.hideOnKey' )
	const mode = preferences.value( 'actions.hideOnKeyMode' ) || 'hold'

	if ( !UiohookKey[key] ) {

		return

	}

	log.info( `Setting: Hide on Key (${mode})` )

	const hide = () => {

		windows.hideWindow()
		hiddenByKey = true

	}

	const show = () => {

		windows.showWindow()
		hiddenByKey = false

	}

	switch ( mode ) {

	case 'toggle': {

		registerShortcut( [ key ], () => ( windows.hidden ? show() : hide() ) )

		break

	}

	// Hide now, and let the next ADS click bring the crosshair back. Lets you
	// drop into first-person without holding a key the whole time.
	case 'press': {

		const adsButton = Number.parseInt( preferences.value( 'actions.hideOnMouse' ), 10 )
		const revealButton = adsButton > 0 ? adsButton : RIGHT_MOUSE_BUTTON

		registerShortcut( [ key ], () => hide() )

		const listener = event => {

			if ( event.button === revealButton && hiddenByKey ) {

				show()

			}

		}

		uIOhook.on( 'mousedown', listener )
		registeredShortcuts.push( { event: 'mousedown', listener } )

		break

	}

	default: {

		registerShortcut( [ key ], hide, show )

	}

	}

	uIOhook.start()

}

const tiltCrosshair = angle => {

	// Every crosshair tilts, not just the main one (#561).
	setCrosshairProperties( { '--tilt-angle': `${angle || 0}deg` } )

}

const tilt = async () => {

	if ( !ensureIOHookAvailable( 'Tilt controls' ) ) {

		return

	}

	// Check accessibility permissions before starting
	if ( !accessibility.checkAccessibilityPermissions() ) {

		log.warn( 'Tilt controls require accessibility permissions' )
		accessibility.showAccessibilityDisabledNotification()

		return

	}

	const tiltAngle = Number.parseInt( preferences.value( 'actions.tiltAngle' ), 10 )
	const tiltToggle = checkboxTrue( preferences.value( 'actions.tiltToggle' ), 'tiltToggle' )
	const tiltLeft = preferences.value( 'actions.tiltLeft' )
	const tiltRight = preferences.value( 'actions.tiltRight' )

	log.info( 'Setting: Tilt' )

	if ( UiohookKey[tiltLeft] ) {

		if ( tiltToggle ) {

			registerShortcut( [ tiltLeft ], () => {

				const tilted = preferences.value( 'hidden.tilted' )
				if ( tilted ) {

					tiltCrosshair( 0 )

				} else {

					tiltCrosshair( tiltAngle * -1 )

				}

				preferences.value( 'hidden.tilted', !tilted )

			} )

		} else {

			registerShortcut(
				[ tiltLeft ],
				() => tiltCrosshair( tiltAngle * -1 ),
				() => tiltCrosshair( 0 ),
			)

		}

	}

	if ( UiohookKey[tiltRight] ) {

		if ( tiltToggle ) {

			registerShortcut( [ tiltRight ], () => {

				const tilted = preferences.value( 'hidden.tilted' )
				if ( tilted ) {

					tiltCrosshair( 0 )

				} else {

					tiltCrosshair( tiltAngle )

				}

				preferences.value( 'hidden.tilted', !tilted )

			} )

		} else {

			registerShortcut(
				[ tiltRight ],
				() => tiltCrosshair( tiltAngle ),
				() => tiltCrosshair( 0 ),
			)

		}

	}

	uIOhook.start()

}

const resizeOnADS = async () => {

	if ( !ensureIOHookAvailable( 'ADS resize' ) ) {

		return

	}

	// Check accessibility permissions before starting
	if ( !accessibility.checkAccessibilityPermissions() ) {

		log.warn( 'ADS resize requires accessibility permissions' )
		accessibility.showAccessibilityDisabledNotification()

		return

	}

	const ads = preferences.value( 'actions.resizeOnADS' )

	if ( !ads || ads === 'off' ) {

		return

	}

	const adsSize = Number.parseInt( preferences.value( 'actions.ADSSize' ), 10 ) || 50
	const adsToggle = ads === 'toggle'
	const oldCrosshairSize = Number.parseInt( preferences.value( 'crosshair.size' ), 10 )
	const newCrosshairSize = adsSize

	log.info( 'Setting: ADS Resize' )

	if ( adsToggle ) {

		const listener = event => {

			if ( event.button === RIGHT_MOUSE_BUTTON ) {

				const adsed = preferences.value( 'hidden.ADSed' )
				const size = adsed ? oldCrosshairSize : newCrosshairSize

				setCrosshairProperties( {
					'--crosshair-width': `${size}px`,
					'--crosshair-height': `${size}px`,
				} )

				preferences.value( 'hidden.ADSed', !adsed )

			}

		}

		uIOhook.on( 'mousedown', listener )
		registeredShortcuts.push( { event: 'mousedown', listener } )

	} else {

		const mouseDownListener = event => {

			if ( event.button === RIGHT_MOUSE_BUTTON ) {

				setCrosshairProperties( {
					'--crosshair-width': `${newCrosshairSize}px`,
					'--crosshair-height': `${newCrosshairSize}px`,
				} )

			}

		}

		uIOhook.on( 'mousedown', mouseDownListener )
		registeredShortcuts.push( { event: 'mousedown', listener: mouseDownListener } )

		const mouseUpListener = event => {

			if ( event.button === RIGHT_MOUSE_BUTTON ) {

				// Size only. Opacity belongs to Hide on ADS; writing it here
				// overrode "Show on ADS" and kept the crosshair visible (#539).
				setCrosshairProperties( {
					'--crosshair-width': `${oldCrosshairSize}px`,
					'--crosshair-height': `${oldCrosshairSize}px`,
				} )

			}

		}

		uIOhook.on( 'mouseup', mouseUpListener )
		registeredShortcuts.push( { event: 'mouseup', listener: mouseUpListener } )

	}

	uIOhook.start()

}

const iohook = {
	unregisterIOHook,
	followMouse,
	hideOnMouse,
	hideOnKey,
	tilt,
	resizeOnADS,
}

module.exports = iohook
