/*
	Moving a v3 install to CrossOver 4.

	CrossOver 4 is published as the GitHub "Latest" release with
	minimumSystemVersion and stagingPercentage in latest*.yml (see
	docs/v4-rollout.md). Background checks honor the staged rollout. A click on
	the announcement's "Update" button is consent, so it skips the staging
	bucket, but never the kill switch: stagingPercentage 0 stops clicks too.

	electron-updater is pinned to 6.3.0, where isStagingMatch is an instance
	method that isUpdateAvailable awaits. Overriding it on the instance is the
	least invasive way in; test/unit/v4-update.test.js pins the behavior.
*/
const { majorOf } = require( './v4-support' )

const MESSAGES = {
	downloading: 'Downloading CrossOver 4. It installs when you restart.',
	ready: 'CrossOver 4 is ready. Restart CrossOver to finish.',
	failed: 'Couldn\'t download CrossOver 4, so the download page is open.',
	notAvailable: 'CrossOver 4 isn\'t available for this computer yet.',
	opened: 'The CrossOver 4 download page is open.',
}

/*
	QA channels, set by hand as hidden.updateChannel in preferences.json. Both
	let a v3 install see a v4 pre-release in the real feed, so nothing has to be
	published to rehearse the update.
	'v4'          the background update, as for an install inside the rollout
	'v4-announce' the announcement and its button, as for an install outside it:
	              nothing downloads in the background, and the announcement
	              shows even while announcement.json is off for everyone else
*/
const ANNOUNCEMENT_TEST_CHANNEL = 'v4-announce'
const TEST_CHANNELS = new Set( [ 'v4', ANNOUNCEMENT_TEST_CHANNEL ] )

// Null or unparseable staging means "everyone"; only an explicit 0 stops a click
const bypassStaging = updater => {

	updater.isStagingMatch = async updateInfo => Number.parseInt( updateInfo?.stagingPercentage, 10 ) !== 0

}

// One download at a time, shared by the button and the background check
let pending = null

const download = ( updater, cancellationToken ) => {

	if ( !pending ) {

		pending = Promise.resolve()
			.then( () => updater.downloadUpdate( cancellationToken ) )
			.catch( error => {

				pending = null
				throw error

			} )

	}

	return pending

}

const resetForTests = () => {

	pending = null

}

/*
	The button. Resolves to one of: 'ready', 'failed', 'not-available'.
	report(message) updates the banner; openUrl(url) opens the browser.
*/
const updateToV4 = async ( { updater, url, openUrl, report = () => {}, log = console } ) => {

	bypassStaging( updater )
	updater.autoDownload = false

	let result

	try {

		result = await updater.checkForUpdates()

	} catch ( error ) {

		// Offline, GitHub down or rate-limited: hand over the download page
		log.warn( 'v4 update: check failed', error?.message )
		openUrl( url )
		report( MESSAGES.failed )

		return 'failed'

	}

	// No result: unpackaged build. No token: not available (kill switch, OS gate).
	if ( !result ) {

		openUrl( url )
		report( MESSAGES.failed )

		return 'failed'

	}

	if ( !result.cancellationToken || !( majorOf( result.updateInfo?.version ) >= 4 ) ) {

		report( MESSAGES.notAvailable )

		return 'not-available'

	}

	report( MESSAGES.downloading )

	try {

		await download( updater, result.cancellationToken )
		report( MESSAGES.ready )

		return 'ready'

	} catch ( error ) {

		log.warn( 'v4 update: download failed', error?.message )
		openUrl( url )
		report( MESSAGES.failed )

		return 'failed'

	}

}

/*
	Background policy for any update the check finds. v3 updates download as
	before. A v4 update downloads only where v4 runs, the install can be
	replaced in place, and the person hasn't already been to v4 and back.
*/
const shouldDownload = ( { version, support, rolledBack, declined } ) => {

	if ( !( majorOf( version ) >= 4 ) ) {

		return true

	}

	// "Never update" on the announcement, or already tried v4 and came back
	if ( declined || rolledBack ) {

		return false

	}

	return Boolean( support?.supported && support.canUpdateInPlace )

}

module.exports = { ANNOUNCEMENT_TEST_CHANNEL, MESSAGES, TEST_CHANNELS, bypassStaging, download, resetForTests, shouldDownload, updateToV4 }
