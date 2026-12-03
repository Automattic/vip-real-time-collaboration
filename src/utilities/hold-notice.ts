/**
 * A notice for a document rotation that holds this tab's edits for longer
 * than usual. While held, an edit, an undo or a redo shows only when the
 * hold ends, so without it a pressed undo looks broken.
 *
 * A short hold shows nothing. The editor's snackbar announces the notice
 * politely to screen readers, takes no focus, and floats over the editor,
 * so nothing moves.
 */

import { dispatch } from '@wordpress/data';
import { __ } from '@wordpress/i18n';

export const HOLD_NOTICE_ID = 'vip-rtc/document-rotation-hold';

/** Holds shorter than this show nothing. */
export const HOLD_NOTICE_DELAY_MS = 500;

interface NoticesStore {
	createNotice: ( status: string, content: string, options: Record< string, unknown > ) => unknown;
	removeNotice: ( id: string ) => unknown;
}

export interface HoldNotice {
	/** A room started holding. */
	start: ( room: object ) => void;
	/** A room stopped holding. The notice goes once no room holds. */
	stop: ( room: object ) => void;
}

export function createHoldNotice(
	notices: () => NoticesStore = () =>
		( dispatch as ( store: string ) => unknown )( 'core/notices' ) as NoticesStore,
	delayMs = HOLD_NOTICE_DELAY_MS
): HoldNotice {
	const holding = new Set< object >();
	let timer: ReturnType< typeof setTimeout > | null = null;
	let shown = false;

	return {
		start( room ) {
			holding.add( room );
			if ( timer || shown ) {
				return;
			}
			timer = setTimeout( () => {
				timer = null;
				shown = true;
				notices().createNotice(
					'info',
					__( 'Syncing your changes…', 'vip-real-time-collaboration' ),
					{
						id: HOLD_NOTICE_ID,
						type: 'snackbar',
						isDismissible: false,
					}
				);
			}, delayMs );
		},
		stop( room ) {
			if ( ! holding.delete( room ) || holding.size > 0 ) {
				return;
			}
			if ( timer ) {
				clearTimeout( timer );
				timer = null;
			}
			if ( shown ) {
				shown = false;
				notices().removeNotice( HOLD_NOTICE_ID );
			}
		},
	};
}

/** The notice of every room of this tab. */
export const holdNotice = createHoldNotice();
