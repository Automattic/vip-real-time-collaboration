/**
 * Document rotation in real editors.
 *
 * The WebSocket server must run with a low rotation threshold, so that a
 * rotation starts after a short editing session:
 *
 *   VIP_RTC_WS_ROTATION_THRESHOLD_BYTES=16384
 *   VIP_RTC_WS_ROTATION_COOLDOWN_SECONDS=5
 *
 * and the default rotation timeout (VIP_RTC_WS_ROTATION_TIMEOUT_SECONDS, 3).
 *
 * Set METRICS_URL to the server's metrics endpoint. Tests that restart the
 * server need WS_RESTART_COMMAND, a shell command that restarts it.
 *
 * Each tab's WebSocket goes through `page.routeWebSocket`, which records the
 * rotation messages and can drop or cut them to simulate failures.
 */

/**
 * External dependencies
 */
import { exec, execSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { Editor, RequestUtils, test } from '@wordpress/e2e-test-utils-playwright';
import * as Yjs from 'yjs';

/**
 * Internal dependencies
 */
import { decodeMessage, encodeMessage } from '../../../websocket-server/protocol';
import {
	ROTATION_MESSAGE_TYPE,
	decodeServerRotationMessage,
	encodeServerRotationMessage,
} from '../../../websocket-server/rotation-protocol';

const METRICS_URL = process.env.METRICS_URL ?? 'http://localhost:9095/metrics';
const WP_ENV_DIR = process.env.WP_ENV_DIR ?? process.cwd();
const ROTATION_WAIT_MS = 30_000;
const WS_RESTART_COMMAND = process.env.WS_RESTART_COMMAND;
// A shell command that makes the room worker that holds the post rooms fail.
const WS_CRASH_WORKER_COMMAND = process.env.WS_CRASH_WORKER_COMMAND;

const SERVER_KINDS: Record< number, string > = {
	10: 'hold',
	11: 'rebuild',
	12: 'replace',
	13: 'release',
	14: 'welcome',
};
const CLIENT_KINDS: Record< number, string > = {
	0: 'hello',
	1: 'held',
	2: 'rebuilt',
	3: 'abort',
};

type Direction = 'in' | 'out';

/** Rotation messages seen on one tab's socket, and switches to break it. */
interface SocketTap {
	events: Array< { direction: Direction; kind: string } >;
	/** Console messages of the page, for a failure report. */
	logs: string[];
	/** Drop client messages of this kind instead of sending them. */
	dropOutgoing: Set< string >;
	/** Refuse new connections and close the current one. */
	blocked: boolean;
	/** Hold back server messages from the first one of this kind on, until `flush`. */
	delayIncomingFrom: string | null;
	flush: () => void;
	/** Send this server message instead, for rotation messages of the given kind. */
	rewriteIncoming?: { kind: string; rewrite: ( payload: Uint8Array ) => Uint8Array };
	onEvent?: ( direction: Direction, kind: string ) => void;
	/**
	 * Milliseconds that each message waits, by direction and rotation kind
	 * (null for other messages). Messages keep their order.
	 */
	latency?: ( direction: Direction, kind: string | null ) => number;
}

interface Tab {
	name: string;
	context: BrowserContext;
	page: Page;
	editor: Editor;
	tap: SocketTap;
}

function rotationKind( data: string | Buffer, direction: Direction ): string | null {
	if ( typeof data === 'string' ) {
		return null;
	}
	try {
		const message = decodeMessage( new Uint8Array( data ) );
		if ( message.type === 'room_closed' ) {
			return `room_closed ${ message.code }`;
		}
		if (
			message.type === 'subscribe' ||
			message.type === 'unsubscribe' ||
			message.type === 'subscribed'
		) {
			return message.type;
		}
		if ( message.type !== 'data' ) {
			return null;
		}
		if ( message.payload[ 0 ] !== ROTATION_MESSAGE_TYPE ) {
			// With TAP_TRACE, sync and awareness messages of post rooms too.
			if ( ! process.env.TAP_TRACE || ! message.room.includes( '/post-' ) ) {
				return null;
			}
			const kind =
				message.payload[ 0 ] === 0
					? [ 'step1', 'step2', 'update' ][ message.payload[ 1 ] ?? 9 ]
					: 'awareness';
			return `${ kind }(${ message.payload.byteLength })`;
		}
		const kinds = direction === 'in' ? SERVER_KINDS : CLIENT_KINDS;
		return kinds[ message.payload[ 1 ] ?? -1 ] ?? 'unknown';
	} catch {
		return null;
	}
}

/** Change the room payload of a multiplex `data` message. */
function rewriteRoomPayload(
	data: Buffer,
	rewrite: ( payload: Uint8Array ) => Uint8Array
): Buffer {
	const message = decodeMessage( new Uint8Array( data ) );
	if ( message.type !== 'data' ) {
		return data;
	}
	return Buffer.from( encodeMessage( { ...message, payload: rewrite( message.payload ) } ) );
}

/** A `replace` with a document that Gutenberg refuses: it is not newer. */
function unusableReplacement( payload: Uint8Array ): Uint8Array {
	const message = decodeServerRotationMessage( payload );
	if ( message.kind !== 'replace' ) {
		return payload;
	}
	return encodeServerRotationMessage( {
		...message,
		update: Yjs.encodeStateAsUpdateV2( new Yjs.Doc() ),
	} );
}

async function tapWebSockets( page: Page ): Promise< SocketTap > {
	const delayed: Array< () => void > = [];
	let delaying = false;
	const tap: SocketTap = {
		events: [],
		logs: [],
		dropOutgoing: new Set(),
		blocked: false,
		delayIncomingFrom: null,
		flush: () => {
			tap.delayIncomingFrom = null;
			delaying = false;
			delayed.splice( 0 ).forEach( send => send() );
		},
	};
	await page.routeWebSocket( /\/vip-rtc/, ws => {
		if ( tap.blocked ) {
			void ws.close( { code: 1006 } ).catch( () => {} );
			return;
		}
		const server = ws.connectToServer();
		// Messages of each direction wait in order, as on a real connection:
		// each goes out at its own time, but never before the one before it.
		const queues: Record< Direction, Array< { at: number; send: () => void } > > = {
			in: [],
			out: [],
		};
		const drain = ( direction: Direction ) => {
			const queue = queues[ direction ];
			while ( queue.length > 0 && queue[ 0 ]!.at <= Date.now() ) {
				try {
					queue.shift()!.send();
				} catch {
					// The socket closed while the message waited.
				}
			}
			if ( queue.length > 0 ) {
				setTimeout( () => drain( direction ), queue[ 0 ]!.at - Date.now() );
			}
		};
		const later = ( direction: Direction, kind: string | null, send: () => void ) => {
			const wait = tap.latency?.( direction, kind ) ?? 0;
			const queue = queues[ direction ];
			if ( wait <= 0 && queue.length === 0 ) {
				send();
				return;
			}
			const previous = queue.length > 0 ? queue[ queue.length - 1 ]!.at : 0;
			queue.push( { at: Math.max( previous, Date.now() + wait ), send } );
			if ( queue.length === 1 ) {
				setTimeout( () => drain( direction ), wait );
			}
		};
		ws.onMessage( message => {
			const kind = rotationKind( message, 'out' );
			if ( kind ) {
				tap.events.push( { direction: 'out', kind } );
				tap.onEvent?.( 'out', kind );
				if ( tap.dropOutgoing.has( kind ) ) {
					return;
				}
			}
			later( 'out', kind, () => server.send( message ) );
		} );
		server.onMessage( message => {
			const kind = rotationKind( message, 'in' );
			let data = message;
			if ( kind ) {
				tap.events.push( { direction: 'in', kind } );
				tap.onEvent?.( 'in', kind );
				if ( tap.rewriteIncoming?.kind === kind ) {
					data = rewriteRoomPayload( message as Buffer, tap.rewriteIncoming.rewrite );
				}
				if ( tap.delayIncomingFrom === kind ) {
					delaying = true;
				}
			}
			if ( delaying ) {
				delayed.push( () => ws.send( data ) );
				return;
			}
			later( 'in', kind, () => ws.send( data ) );
		} );
		ws.onClose( ( code, reason ) => {
			void server.close( { code, reason } ).catch( () => {} );
		} );
		server.onClose( ( code, reason ) => {
			void ws.close( { code, reason } ).catch( () => {} );
		} );
	} );
	return tap;
}

function count( tap: SocketTap, direction: Direction, kind: string ): number {
	return tap.events.filter( event => event.direction === direction && event.kind === kind ).length;
}

async function readMetric( name: string, labels = '' ): Promise< number > {
	const response = await fetch( METRICS_URL );
	const text = await response.text();
	const line = text
		.split( '\n' )
		.find( candidate => candidate.startsWith( `${ name }${ labels } ` ) );
	return line ? Number( line.split( ' ' ).pop() ) : 0;
}

const rotations = ( outcome: string ) =>
	readMetric( 'wpvip_rtc_doc_rotations_total', `{outcome="${ outcome }"}` );

async function login(
	browser: Browser,
	username: string,
	password: string
): Promise< BrowserContext > {
	const context = await browser.newContext();
	const page = await context.newPage();
	await page.goto( '/wp-login.php' );
	await page.locator( '#user_login' ).fill( username );
	await page.locator( '#user_pass' ).fill( password );
	await page.locator( '#wp-submit' ).click();
	await page.waitForURL( /wp-admin/ );
	await page.close();
	return context;
}

/** Every tab of the current test, to report their messages when it fails. */
const openedTabs: Tab[] = [];

async function openEditor( name: string, context: BrowserContext, postId: number ): Promise< Tab > {
	const page = await context.newPage();
	const tap = await tapWebSockets( page );
	// The plugin's warnings and errors, and page errors, for a failure report.
	page.on( 'console', message => {
		if ( message.type() === 'error' || message.text().startsWith( '[vip-rtc' ) ) {
			tap.logs.push( `${ message.type() }: ${ message.text() }`.slice( 0, 300 ) );
		}
	} );
	page.on( 'pageerror', error => tap.logs.push( `pageerror: ${ error.message }`.slice( 0, 300 ) ) );
	// Keep the page's sockets, so that a test can close them as the page would.
	await page.addInitScript( () => {
		const sockets: WebSocket[] = [];
		( window as any ).__vipRtcSockets = sockets;
		const Native = window.WebSocket;
		window.WebSocket = class extends Native {
			public constructor( ...args: ConstructorParameters< typeof WebSocket > ) {
				super( ...args );
				sockets.push( this );
			}
		};
	} );
	await page.goto( `/wp-admin/post.php?post=${ postId }&action=edit` );
	const editor = new Editor( { page } );
	await editor.setPreferences( 'core/edit-post', { welcomeGuide: false, fullscreenMode: false } );
	await editor.canvas.locator( 'body > *' ).first().waitFor( { state: 'attached' } );
	// Wait until the room is subscribed and synced.
	await expect.poll( () => count( tap, 'out', 'hello' ), { timeout: 15_000 } ).toBeGreaterThan( 0 );
	const tab = { name, context, page, editor, tap };
	openedTabs.push( tab );
	return tab;
}

const contentOf = ( tab: Tab ): Promise< string > =>
	tab.page.evaluate( () =>
		( window as any ).wp.data.select( 'core/editor' ).getEditedPostContent()
	);

const occurrences = ( haystack: string, needle: string ): number =>
	haystack.split( needle ).length - 1;

/** Wait until every tab shows the same content, and return it. */
async function expectSameContent( tabs: Tab[] ): Promise< string > {
	let contents: string[] = [];
	// The same content in two polls in a row: tabs can agree for a moment
	// while an edit is still on its way.
	let previous: string | null = null;
	await expect
		.poll(
			async () => {
				contents = await Promise.all( tabs.map( contentOf ) );
				const same = contents.every( content => content === contents[ 0 ] );
				const settled = same && previous === contents[ 0 ];
				previous = same ? ( contents[ 0 ] as string ) : null;
				return settled;
			},
			{ timeout: 15_000, intervals: [ 500 ] }
		)
		.toBe( true )
		.catch( error => {
			// Where the first different tab differs from the first tab.
			const first = contents[ 0 ] ?? '';
			const other = contents.find( content => content !== first ) ?? '';
			let at = 0;
			while ( at < first.length && first[ at ] === other[ at ] ) {
				at++;
			}
			const around = ( text: string ) =>
				JSON.stringify( text.slice( Math.max( 0, at - 80 ), at + 120 ) );
			throw new Error(
				`${ error }\nTabs: ${ tabs.map( tab => tab.name ).join( ', ' ) }\nFirst: ${ around(
					first
				) }\nOther (${ tabs[ contents.indexOf( other ) ]?.name }): ${ around( other ) }\n${ tabs
					.map(
						tab =>
							`${ tab.name }: ${ tab.tap.events
								.map( event => `${ event.direction }:${ event.kind }` )
								.join( ' ' ) }`
					)
					.join( '\n' ) }`
			);
		} );
	return contents[ 0 ] ?? '';
}

async function expectNoDisconnectNotice( tab: Tab ): Promise< void > {
	await expect( tab.page.getByRole( 'dialog' ) ).toHaveCount( 0 );
	await expect( tab.page.getByText( /connection (lost|interrupted)|disconnected/i ) ).toHaveCount(
		0
	);
}

/** The names in the collaborators button, in their order. */
function presenceOrder( tab: Tab ): Promise< string[] > {
	return tab.page
		.getByRole( 'button', { name: /Collaborators list/ } )
		.locator( '[aria-label]' )
		.evaluateAll( elements =>
			elements.map( element => element.getAttribute( 'aria-label' ) ?? '' )
		);
}

/** Record every join or leave notice of a tab from now on. */
async function watchPresenceNotices( tab: Tab ): Promise< void > {
	await tab.page.evaluate( () => {
		const { select, subscribe } = ( window as any ).wp.data;
		const seen: string[] = ( ( window as any ).__presenceNotices = [] );
		// Notices that are already shown, from when the tabs opened. A new
		// notice with the same ID is a new object.
		const shown = new Set( select( 'core/notices' ).getNotices() );
		subscribe( () => {
			for ( const notice of select( 'core/notices' ).getNotices() ) {
				const content = String( notice.content );
				if (
					/has (joined|left) the post/.test( content ) &&
					! shown.has( notice ) &&
					! seen.includes( content )
				) {
					seen.push( content );
				}
			}
		} );
	} );
}

const presenceNotices = ( tab: Tab ): Promise< string[] > =>
	tab.page.evaluate( () => ( window as any ).__presenceNotices as string[] );

async function expectPresence( tab: Tab, online: number ): Promise< void > {
	await expect(
		tab.page.getByRole( 'button', { name: `Collaborators list, ${ online } online` } )
	).toBeVisible( { timeout: 15_000 } );
}

/**
 * Grow the document's history: rewrite one paragraph many times. Each
 * rewrite is a separate update, and its deleted text stays in the history.
 */
async function churn( tab: Tab, blockIndex: number, rounds: number ): Promise< void > {
	await tab.page.evaluate(
		async ( { index, total } ) => {
			const { select, dispatch } = ( window as any ).wp.data;
			const block = select( 'core/block-editor' ).getBlocks()[ index ];
			for ( let round = 0; round < total; round++ ) {
				const words = Array.from( { length: 12 }, ( _, word ) =>
					( ( round * 7 + word * 13 ) % 97 ).toString( 36 ).repeat( 3 )
				);
				dispatch( 'core/block-editor' ).updateBlockAttributes( block.clientId, {
					content: `Churn ${ round }: ${ words.join( ' ' ) }`,
				} );
				await new Promise( resolve => setTimeout( resolve, 5 ) );
			}
			dispatch( 'core/block-editor' ).updateBlockAttributes( block.clientId, {
				content: 'Churned paragraph.',
			} );
		},
		{ index: blockIndex, total: rounds }
	);
}

/** Read the persisted `_crdt_document` of a post: its generation and size. */
function readPersistedDoc( postId: number ): { generation: number; bytes: number } | null {
	let output: string;
	try {
		output = execSync( `npx wp-env run tests-cli wp post meta get ${ postId } _crdt_document`, {
			cwd: WP_ENV_DIR,
			stdio: [ 'ignore', 'pipe', 'ignore' ],
		} ).toString();
	} catch {
		return null;
	}
	const json = output.split( '\n' ).find( line => line.startsWith( '{' ) );
	if ( ! json ) {
		return null;
	}
	const update = Buffer.from( JSON.parse( json ).document, 'base64' );
	const doc = new Yjs.Doc();
	Yjs.applyUpdateV2( doc, update );
	const generation = doc.getMap( 'state' ).get( 'generation' );
	doc.destroy();
	return { generation: typeof generation === 'number' ? generation : 0, bytes: update.byteLength };
}

function run( command: string ): Promise< void > {
	return new Promise( ( resolve, reject ) =>
		exec( command, error => ( error ? reject( error ) : resolve() ) )
	);
}

/** Matches one typed token, and not a longer one that starts with it. */
const tokenPattern = ( token: string ) => new RegExp( `${ token }(?![0-9])`, 'g' );

/** Expect each token of a typist exactly once in the content. */
function expectEachTokenOnce( content: string, prefix: string, total: number ): void {
	const wrong = Array.from( { length: total }, ( _, index ) => `${ prefix }${ index }` )
		.map( token => [ token, content.match( tokenPattern( token ) )?.length ?? 0 ] as const )
		.filter( ( [ , found ] ) => found !== 1 );
	// The typed run, to see what happened to the wrong tokens.
	const start = content.indexOf( ` ${ prefix }0` );
	const run = content.slice(
		Math.max( 0, start - 40 ),
		start + total * ( prefix.length + 4 ) + 80
	);
	expect( wrong, `tokens of ${ prefix } in: ${ run }` ).toEqual( [] );
}

/** Type numbered tokens into the paragraph that contains `text`. */
async function typeTokens(
	tab: Tab,
	text: string,
	prefix: string,
	total: number,
	delay = 15
): Promise< void > {
	await clickParagraph( tab, text );
	for ( let index = 0; index < total; index++ ) {
		await tab.page.keyboard.type( ` ${ prefix }${ index }`, { delay } );
	}
}

/** Add paragraphs at the end of the post, without moving anyone's selection. */
function appendParagraphs( tab: Tab, contents: string[] ): Promise< void > {
	return tab.page.evaluate( texts => {
		const { dispatch, select } = ( window as any ).wp.data;
		const { createBlock } = ( window as any ).wp.blocks;
		dispatch( 'core/block-editor' ).insertBlocks(
			texts.map( content => createBlock( 'core/paragraph', { content } ) ),
			select( 'core/block-editor' ).getBlockCount(),
			undefined,
			false
		);
	}, contents );
}

/** Save the post as the Save button does, without moving the focus. */
function savePost( tab: Tab ): Promise< void > {
	return tab.page.evaluate( async () => {
		const { dispatch, select } = ( window as any ).wp.data;
		await dispatch( 'core/editor' ).savePost();
		if ( select( 'core/editor' ).didPostSaveRequestFail() ) {
			throw new Error( 'The post did not save' );
		}
	} );
}

async function clickParagraph( tab: Tab, text: string ): Promise< void > {
	const paragraph = tab.editor.canvas
		.locator( '[data-type="core/paragraph"]', { hasText: text } )
		.first();
	// While other users change the blocks, a click can land on the inserter
	// between blocks, and the keystrokes then go to its search field. Check
	// that the editor's caret is in the paragraph and no field has the focus.
	await expect( async () => {
		await paragraph.click();
		const blockId = await paragraph.getAttribute( 'data-block' );
		expect(
			await tab.page.evaluate( () => {
				const start = ( window as any ).wp.data.select( 'core/block-editor' ).getSelectionStart();
				const focused = document.activeElement?.tagName;
				return {
					clientId: start?.clientId,
					hasOffset: 'number' === typeof start?.offset,
					inField: focused === 'INPUT' || focused === 'TEXTAREA',
				};
			} )
		).toEqual( { clientId: blockId, hasOffset: true, inField: false } );
	} ).toPass( { timeout: 15_000 } );
	await tab.page.keyboard.press( 'End' );
}

function waitForEvent( tab: Tab, direction: Direction, kind: string, timeout = ROTATION_WAIT_MS ) {
	return expect.poll( () => count( tab.tap, direction, kind ), { timeout } ).toBeGreaterThan( 0 );
}

/**
 * Close the tab's sockets from the page. The server sees the connection end,
 * and the client connects again by itself. Closing a routed socket from the
 * test does not close its server side.
 */
async function cutConnection( tab: Tab ): Promise< void > {
	await tab.page.evaluate( () =>
		( ( window as any ).__vipRtcSockets as WebSocket[] ).forEach( socket => socket.close( 4001 ) )
	);
}

test.describe( 'Document rotation', () => {
	const password = randomUUID();
	const tabs: Tab[] = [];
	let postId: number;

	test.beforeAll( async ( { requestUtils } ) => {
		await requestUtils.activatePlugin( 'gutenberg' );
		await requestUtils.activatePlugin( 'vip-real-time-collaboration' );
		await requestUtils.deleteAllUsers();
		for ( const username of [ 'editor-b', 'editor-c', 'editor-d', 'editor-e' ] ) {
			await requestUtils.createUser( {
				username,
				email: `${ username }@example.com`,
				firstName: username,
				lastName: 'Rotation',
				password,
				roles: [ 'editor' ],
			} );
		}
	} );

	test.beforeEach( async ( { requestUtils } ) => {
		const post = await requestUtils.createPost( {
			date_gmt: new Date().toISOString(),
			title: 'Rotation',
			status: 'draft',
			content:
				'<!-- wp:paragraph --><p>Alpha paragraph.</p><!-- /wp:paragraph -->' +
				'<!-- wp:paragraph --><p>Beta paragraph.</p><!-- /wp:paragraph -->' +
				'<!-- wp:paragraph --><p>Gamma paragraph.</p><!-- /wp:paragraph -->',
		} );
		postId = post.id;
	} );

	test.afterEach( async ( { requestUtils }, testInfo ) => {
		if ( testInfo.status !== testInfo.expectedStatus ) {
			for ( const tab of openedTabs ) {
				// eslint-disable-next-line no-console
				console.log(
					`${ tab.name }: ${ tab.tap.events
						.map( event => `${ event.direction }:${ event.kind }` )
						.join( ' ' ) }`
				);
				for ( const line of tab.tap.logs ) {
					// eslint-disable-next-line no-console
					console.log( `${ tab.name } log: ${ line }` );
				}
			}
		}
		openedTabs.length = 0;
		for ( const tab of tabs.splice( 0 ) ) {
			await tab.context.close().catch( () => {} );
		}
		await requestUtils.deleteAllPosts();
	} );

	test.afterAll( async ( { requestUtils } ) => {
		await requestUtils.deleteAllUsers();
	} );

	async function openThree( browser: Browser, page: Page ): Promise< [ Tab, Tab, Tab ] > {
		// The admin's tab opens first, so it is the leader.
		const a = await openEditor( 'admin', page.context(), postId );
		const b = await openEditor( 'editor-b', await login( browser, 'editor-b', password ), postId );
		const c = await openEditor( 'editor-c', await login( browser, 'editor-c', password ), postId );
		tabs.push( b, c );
		for ( const tab of [ a, b, c ] ) {
			await expectPresence( tab, 3 );
		}
		return [ a, b, c ];
	}

	test( 'rotates while a user types, keeping content, presence and each user’s undo', async ( {
		browser,
		page,
	} ) => {
		const [ a, b, c ] = await openThree( browser, page );

		// C makes an edit of its own before the rotation, to undo after it.
		await clickParagraph( c, 'Gamma paragraph.' );
		await c.page.keyboard.type( ' C before.' );
		await expectSameContent( [ a, b, c ] );

		const orders = await Promise.all( [ a, b, c ].map( presenceOrder ) );
		for ( const tab of [ a, b, c ] ) {
			await watchPresenceNotices( tab );
		}

		// B types in the second paragraph throughout the rotation.
		await clickParagraph( b, 'Beta paragraph.' );
		const rotatedBefore = await rotations( 'rotated' );
		const removedBefore = await readMetric( 'wpvip_rtc_doc_rotation_bytes_removed_total' );
		const typing = ( async () => {
			for ( let word = 0; word < 40; word++ ) {
				await b.page.keyboard.type( ` b${ word }`, { delay: 15 } );
			}
		} )();

		// A grows the history past the threshold.
		await churn( a, 0, 400 );
		await typing;

		await expect
			.poll( () => rotations( 'rotated' ), { timeout: ROTATION_WAIT_MS } )
			.toBeGreaterThan( rotatedBefore );
		for ( const tab of [ a, b, c ] ) {
			await expect.poll( () => count( tab.tap, 'in', 'replace' ) ).toBeGreaterThan( 0 );
		}

		// Everyone has the same content, once.
		const content = await expectSameContent( [ a, b, c ] );
		expect( occurrences( content, 'Churned paragraph.' ) ).toBe( 1 );
		expect( occurrences( content, 'Beta paragraph.' ) ).toBe( 1 );
		expect( occurrences( content, 'C before.' ) ).toBe( 1 );
		for ( let word = 0; word < 40; word++ ) {
			expect(
				occurrences( content, ` b${ word } ` ) + occurrences( content, ` b${ word }<` )
			).toBe( 1 );
		}

		// The document shrank. Saving persists the new generation.
		expect( await readMetric( 'wpvip_rtc_doc_rotation_bytes_removed_total' ) ).toBeGreaterThan(
			removedBefore
		);
		await a.editor.saveDraft();
		await expect
			.poll( () => readPersistedDoc( postId )?.generation, { timeout: 15_000 } )
			.toBe( 1 );

		// Presence survives in the same order, without a disconnect notice,
		// and nobody appeared to leave or join.
		for ( const [ index, tab ] of [ a, b, c ].entries() ) {
			await expectPresence( tab, 3 );
			await expectNoDisconnectNotice( tab );
			expect( await presenceOrder( tab ) ).toEqual( orders[ index ] );
			expect( await presenceNotices( tab ) ).toEqual( [] );
		}

		// C undoes its own edit only, and redoes it.
		await c.editor.canvas.getByText( 'C before.', { exact: false } ).click();
		await c.page.keyboard.press( 'ControlOrMeta+z' );
		await expect.poll( async () => occurrences( await contentOf( a ), 'C before.' ) ).toBe( 0 );
		let after = await expectSameContent( [ a, b, c ] );
		expect( occurrences( after, ' b39' ) ).toBe( 1 );
		expect( occurrences( after, 'Churned paragraph.' ) ).toBe( 1 );
		await c.page.keyboard.press( 'ControlOrMeta+Shift+z' );
		await expect.poll( async () => occurrences( await contentOf( b ), 'C before.' ) ).toBe( 1 );

		// B undoes its last typing, which leaves C's edit alone.
		await b.page.keyboard.press( 'ControlOrMeta+z' );
		await expect.poll( async () => occurrences( await contentOf( a ), ' b39' ) ).toBe( 0 );
		after = await expectSameContent( [ a, b, c ] );
		expect( occurrences( after, 'C before.' ) ).toBe( 1 );
		await b.page.keyboard.press( 'ControlOrMeta+Shift+z' );
		await expect.poll( async () => occurrences( await contentOf( c ), ' b39' ) ).toBe( 1 );
		await expectSameContent( [ a, b, c ] );
	} );

	test( 'keeps added, deleted and formatted blocks, and serves the new generation to a late joiner', async ( {
		browser,
		page,
	} ) => {
		const [ a, b, c ] = await openThree( browser, page );

		// Structural and formatting edits before the rotation.
		await a.page.evaluate( () => {
			const { dispatch, select } = ( window as any ).wp.data;
			const { createBlock } = ( window as any ).wp.blocks;
			const blocks = select( 'core/block-editor' ).getBlocks();
			dispatch( 'core/block-editor' ).removeBlock( blocks[ 2 ].clientId );
			dispatch( 'core/block-editor' ).insertBlock(
				createBlock( 'core/heading', { content: 'Added heading', level: 3 } ),
				1
			);
		} );
		await clickParagraph( b, 'Beta paragraph.' );
		await b.page.keyboard.type( ' ' );
		await b.page.keyboard.press( 'ControlOrMeta+b' );
		await b.page.keyboard.type( 'bold words' );
		await b.page.keyboard.press( 'ControlOrMeta+b' );
		await expectSameContent( [ a, b, c ] );

		await churn( a, 0, 400 );
		await Promise.all( [ a, b, c ].map( tab => waitForEvent( tab, 'in', 'replace' ) ) );

		// Structural and formatting edits after the rotation.
		await c.page.evaluate( () => {
			const { dispatch } = ( window as any ).wp.data;
			const { createBlock } = ( window as any ).wp.blocks;
			dispatch( 'core/block-editor' ).insertBlock(
				createBlock( 'core/paragraph', { content: 'After <em>rotation</em>.' } )
			);
		} );
		const content = await expectSameContent( [ a, b, c ] );
		expect( content ).not.toContain( 'Gamma paragraph.' );
		expect( occurrences( content, 'Added heading' ) ).toBe( 1 );
		expect( occurrences( content, '<strong>bold words</strong>' ) ).toBe( 1 );
		expect( occurrences( content, 'After <em>rotation</em>.' ) ).toBe( 1 );
		expect( occurrences( content, 'Churned paragraph.' ) ).toBe( 1 );

		// A user who joins before anyone saves loads the older persisted
		// generation, which the server replaces with the new one.
		const late = await openEditor(
			'late',
			await browser.newContext( { storageState: await page.context().storageState() } ),
			postId
		);
		tabs.push( late );
		expect( await expectSameContent( [ a, b, c, late ] ) ).toBe( content );

		// Saving persists the new generation.
		await a.editor.saveDraft();
		await expect
			.poll( () => readPersistedDoc( postId )?.generation, { timeout: 15_000 } )
			.toBe( 1 );

		// Reloading keeps the same content, once.
		await late.page.reload();
		await late.editor.canvas.locator( 'body > *' ).first().waitFor( { state: 'attached' } );
		await b.page.reload();
		await b.editor.canvas.locator( 'body > *' ).first().waitFor( { state: 'attached' } );
		expect( await expectSameContent( [ a, b, c, late ] ) ).toBe( content );
		for ( const tab of [ a, b, c, late ] ) {
			await expectPresence( tab, 4 );
			await expectNoDisconnectNotice( tab );
		}
	} );

	test( 'releases everyone when the leader tab closes during the rotation', async ( {
		browser,
		page,
	} ) => {
		const a = await openEditor(
			'admin',
			await browser.newContext( { storageState: await page.context().storageState() } ),
			postId
		);
		const b = await openEditor( 'editor-b', await login( browser, 'editor-b', password ), postId );
		tabs.push( a, b );
		const abortedBefore = await rotations( 'aborted' );

		// The leader never answers, and closes when asked to rebuild.
		a.tap.dropOutgoing.add( 'rebuilt' );
		a.tap.onEvent = ( direction, kind ) => {
			if ( direction === 'in' && kind === 'rebuild' ) {
				void a.page.close();
			}
		};
		await churn( a, 0, 400 );
		await waitForEvent( b, 'in', 'hold' );
		// The first remote change after a tab opens replaces its block client
		// IDs, which clears its selection, so B selects the paragraph again.
		await clickParagraph( b, 'Beta paragraph.' );
		await b.page.keyboard.type( ' typed while held', { delay: 20 } );

		await waitForEvent( b, 'in', 'release' );
		expect( await rotations( 'aborted' ) ).toBeGreaterThan( abortedBefore );
		const content = await contentOf( b );
		expect( occurrences( content, 'typed while held' ) ).toBe( 1 );
		expect( occurrences( content, 'Churned paragraph.' ) ).toBe( 1 );
		await expectNoDisconnectNotice( b );

		// The server has the same content.
		const fresh = await openEditor( 'fresh', a.context, postId );
		expect( await expectSameContent( [ b, fresh ] ) ).toBe( content );
	} );

	test( 'releases everyone when the rotation times out, then rotates later', async ( {
		browser,
		page,
	} ) => {
		const a = await openEditor( 'admin', page.context(), postId );
		const b = await openEditor( 'editor-b', await login( browser, 'editor-b', password ), postId );
		tabs.push( b );
		a.tap.dropOutgoing.add( 'rebuilt' );
		const times: Record< string, number > = {};
		b.tap.onEvent = ( direction, kind ) => {
			if ( direction === 'in' ) {
				times[ kind ] ??= Date.now();
			}
		};

		await churn( a, 0, 400 );
		await waitForEvent( b, 'in', 'hold' );
		// The first remote change after a tab opens replaces its block client
		// IDs, which clears its selection, so B selects the paragraph again.
		await clickParagraph( b, 'Beta paragraph.' );
		await b.page.keyboard.type( ' typed while held', { delay: 20 } );
		await Promise.all( [ a, b ].map( tab => waitForEvent( tab, 'in', 'release', 20_000 ) ) );
		b.tap.onEvent = undefined;
		// The server gives up after its timeout, 3 s by default.
		expect( ( times.release as number ) - ( times.hold as number ) ).toBeLessThan( 4500 );

		let content = await expectSameContent( [ a, b ] );
		expect( occurrences( content, 'typed while held' ) ).toBe( 1 );
		expect( count( b.tap, 'in', 'replace' ) ).toBe( 0 );

		// After the cooldown, a rotation that the leader answers succeeds.
		a.tap.dropOutgoing.clear();
		await churn( a, 2, 400 );
		await Promise.all( [ a, b ].map( tab => waitForEvent( tab, 'in', 'replace' ) ) );
		content = await expectSameContent( [ a, b ] );
		expect( occurrences( content, 'typed while held' ) ).toBe( 1 );
		for ( const tab of [ a, b ] ) {
			await expectNoDisconnectNotice( tab );
		}
	} );

	test( 'keeps every edit when the server restarts during the rotation', async ( {
		browser,
		page,
	} ) => {
		test.skip( ! WS_RESTART_COMMAND, 'Set WS_RESTART_COMMAND to restart the WebSocket server.' );
		const a = await openEditor( 'admin', page.context(), postId );
		const b = await openEditor( 'editor-b', await login( browser, 'editor-b', password ), postId );
		tabs.push( b );
		// Keep the rotation open, and restart the server while everyone holds.
		a.tap.dropOutgoing.add( 'rebuilt' );
		let restart: Promise< void > | null = null;
		a.tap.onEvent = ( direction, kind ) => {
			if ( direction === 'in' && kind === 'hold' && ! restart ) {
				restart = new Promise( ( resolve, reject ) =>
					exec( WS_RESTART_COMMAND as string, error => ( error ? reject( error ) : resolve() ) )
				);
			}
		};

		await churn( a, 0, 400 );
		await waitForEvent( b, 'in', 'hold' );
		// The first remote change after a tab opens replaces its block client
		// IDs, which clears its selection, so B selects the paragraph again.
		await clickParagraph( b, 'Beta paragraph.' );
		await b.page.keyboard.type( ' typed while held', { delay: 20 } );
		await expect.poll( () => restart !== null ).toBe( true );
		await restart;
		a.tap.dropOutgoing.clear();
		a.tap.onEvent = undefined;

		await b.page.keyboard.type( ' and after the restart', { delay: 20 } );
		const content = await expectSameContent( [ a, b ] );
		expect( occurrences( content, 'typed while held' ) ).toBe( 1 );
		expect( occurrences( content, 'and after the restart' ) ).toBe( 1 );
		expect( occurrences( content, 'Churned paragraph.' ) ).toBe( 1 );
		expect( count( a.tap, 'in', 'replace' ) ).toBe( 0 );
	} );

	test( 'keeps the edits of a tab that was offline during the rotation', async ( {
		browser,
		page,
	} ) => {
		const [ a, b, c ] = await openThree( browser, page );

		// C loses its connection, and cannot connect again for now.
		c.tap.blocked = true;
		await cutConnection( c );
		await expectPresence( a, 2 );

		await churn( a, 0, 400 );
		await Promise.all( [ a, b ].map( tab => waitForEvent( tab, 'in', 'replace' ) ) );
		await clickParagraph( b, 'Beta paragraph.' );
		await b.page.keyboard.type( ' after rotation', { delay: 20 } );

		// C edits the same paragraph offline, and another one. The editor
		// shows a connection notice that covers the canvas, so the edits go
		// through the block editor store.
		await c.page.evaluate( () => {
			const { select, dispatch } = ( window as any ).wp.data;
			const blocks = select( 'core/block-editor' ).getBlocks();
			dispatch( 'core/block-editor' ).updateBlockAttributes( blocks[ 1 ].clientId, {
				content: 'Beta paragraph. offline edit',
			} );
			dispatch( 'core/block-editor' ).updateBlockAttributes( blocks[ 2 ].clientId, {
				content: 'Gamma offline paragraph.',
			} );
		} );
		// C comes back with the old generation. The server carries its edits
		// into the new document before it replaces C's.
		c.tap.blocked = false;
		await waitForEvent( c, 'in', 'replace', 60_000 );

		const content = await expectSameContent( [ a, b, c ] );
		expect( occurrences( content, 'Churned paragraph.' ) ).toBe( 1 );
		expect( occurrences( content, 'Beta paragraph.' ) ).toBe( 1 );
		expect( occurrences( content, 'after rotation' ) ).toBe( 1 );
		expect( occurrences( content, 'offline edit' ) ).toBe( 1 );
		expect( occurrences( content, 'Gamma offline paragraph.' ) ).toBe( 1 );
		await expectPresence( c, 3 );
		await expectNoDisconnectNotice( c );
	} );

	test( 'keeps the undo history of a tab that comes back after a rotation it missed', async ( {
		browser,
		page,
	} ) => {
		const [ a, b, c ] = await openThree( browser, page );
		await typeTokens( b, 'Beta paragraph.', 'bw', 30 );
		await expectSameContent( [ a, b, c ] );
		// The editor shows a connection notice that covers the canvas while
		// B is offline, so its history moves through the editor store.
		const moveHistory = ( step: 'undo' | 'redo', times: number ) =>
			b.page.evaluate(
				( { step: direction, times: count } ) => {
					const { dispatch } = ( window as any ).wp.data;
					for ( let index = 0; index < count; index++ ) {
						dispatch( 'core/editor' )[ direction ]();
					}
				},
				{ step, times }
			);

		// B loses its connection, and the others rotate and edit without it.
		b.tap.blocked = true;
		await cutConnection( b );
		await expectPresence( a, 2 );
		await churn( a, 0, 400 );
		await Promise.all( [ a, c ].map( tab => waitForEvent( tab, 'in', 'replace' ) ) );
		await clickParagraph( c, 'Gamma paragraph.' );
		await c.page.keyboard.type( ' C after rotation', { delay: 20 } );

		// B undoes offline, and comes back as a stale client. It redoes while
		// the server holds it, and again after its new document arrives.
		await moveHistory( 'undo', 10 );
		b.tap.latency = ( direction, kind ) => ( direction === 'in' && kind === 'replace' ? 1500 : 0 );
		let redoneWhileHeld: Promise< void > | null = null;
		b.tap.onEvent = ( direction, kind ) => {
			if ( direction === 'in' && kind === 'hold' && ! redoneWhileHeld ) {
				redoneWhileHeld = moveHistory( 'redo', 5 );
			}
		};
		b.tap.blocked = false;
		await waitForEvent( b, 'in', 'replace', 60_000 );
		await expect.poll( () => redoneWhileHeld !== null ).toBe( true );
		await redoneWhileHeld;
		b.tap.onEvent = undefined;
		b.tap.latency = undefined;
		await b.page.waitForTimeout( 500 );
		await moveHistory( 'redo', 5 );

		const content = await expectSameContent( [ a, b, c ] );
		expectEachTokenOnce( content, 'bw', 30 );
		expect( occurrences( content, 'C after rotation' ) ).toBe( 1 );
		expect( occurrences( content, 'Churned paragraph.' ) ).toBe( 1 );
		expect( count( b.tap, 'in', 'replace' ) ).toBe( 1 );
		await expectNoDisconnectNotice( b );
	} );

	/** The content of each block, in order. */
	const blocksOf = ( tab: Tab ): Promise< string[] > =>
		tab.page.evaluate( () =>
			( window as any ).wp.data
				.select( 'core/block-editor' )
				.getBlocks()
				.map( ( block: any ) => String( block.attributes.content ?? '' ) )
		);

	/** Undo or redo through the editor store: a connection notice can cover the canvas. */
	const moveHistory = ( tab: Tab, step: 'undo' | 'redo', times: number ): Promise< void > =>
		tab.page.evaluate(
			async ( { direction, total } ) => {
				const { dispatch } = ( window as any ).wp.data;
				for ( let index = 0; index < total; index++ ) {
					dispatch( 'core/editor' )[ direction ]();
					await new Promise( resolve => setTimeout( resolve, 50 ) );
				}
			},
			{ direction: step, total: times }
		);

	/**
	 * B types, goes offline and edits there, while C adds, deletes and moves
	 * blocks and edits text before and after a rotation that B misses.
	 */
	async function missRotationWithBlockChanges(
		browser: Browser,
		page: Page
	): Promise< [ Tab, Tab, Tab ] > {
		const [ a, b, c ] = await openThree( browser, page );
		await appendParagraphs( a, [ 'Delta paragraph.', 'Epsilon paragraph.' ] );
		await typeTokens( b, 'Beta paragraph.', 'bw', 20 );
		await expectSameContent( [ a, b, c ] );

		b.tap.blocked = true;
		await cutConnection( b );
		await expectPresence( a, 2 );
		// B edits offline.
		await b.page.evaluate( () => {
			const { select, dispatch } = ( window as any ).wp.data;
			const beta = select( 'core/block-editor' )
				.getBlocks()
				.find( ( block: any ) => String( block.attributes.content ).startsWith( 'Beta' ) );
			dispatch( 'core/block-editor' ).updateBlockAttributes( beta.clientId, {
				content: `${ beta.attributes.content } B offline`,
			} );
		} );

		// C adds, deletes and moves blocks before the rotation, and after it.
		const changeBlocks = ( phase: string ) =>
			c.page.evaluate( name => {
				const { select, dispatch } = ( window as any ).wp.data;
				const { createBlock } = ( window as any ).wp.blocks;
				const editor = dispatch( 'core/block-editor' );
				const find = ( start: string ) =>
					select( 'core/block-editor' )
						.getBlocks()
						.find( ( block: any ) => String( block.attributes.content ).startsWith( start ) );
				if ( name === 'before' ) {
					editor.insertBlocks(
						[ createBlock( 'core/paragraph', { content: 'C added block.' } ) ],
						1,
						undefined,
						false
					);
					editor.removeBlock( find( 'Delta' ).clientId, false );
					// Below B's paragraph: a block moved above a paragraph that a
					// tab edits offline loses that edit, with or without a
					// rotation (Gutenberg's block merge).
					editor.moveBlockToPosition( find( 'Epsilon' ).clientId, '', '', 3 );
				} else {
					editor.updateBlockAttributes( find( 'Gamma' ).clientId, {
						content: 'Gamma paragraph. C edit',
					} );
					editor.insertBlocks(
						[ createBlock( 'core/paragraph', { content: 'C later block.' } ) ],
						0,
						undefined,
						false
					);
				}
			}, phase );
		await changeBlocks( 'before' );
		await expectSameContent( [ a, c ] );
		await churn( a, 0, 400 );
		await Promise.all( [ a, c ].map( tab => waitForEvent( tab, 'in', 'replace' ) ) );
		await changeBlocks( 'after' );
		await expectSameContent( [ a, c ] );
		return [ a, b, c ];
	}

	test( 'keeps the whole undo history of a tab that comes back after others changed blocks', async ( {
		browser,
		page,
	} ) => {
		const [ a, b, c ] = await missRotationWithBlockChanges( browser, page );
		b.tap.blocked = false;
		await waitForEvent( b, 'in', 'replace', 60_000 );
		const content = await expectSameContent( [ a, b, c ] );
		expectEachTokenOnce( content, 'bw', 20 );
		for ( const part of [ 'B offline', 'C added block.', 'C later block.', 'C edit' ] ) {
			expect( occurrences( content, part ), part ).toBe( 1 );
		}
		expect( occurrences( content, 'Delta paragraph.' ) ).toBe( 0 );
		const blocks = await blocksOf( a );
		expect( blocks.map( text => text.slice( 0, 7 ) ) ).toEqual( [
			'C later',
			'Churned',
			'C added',
			'Beta pa',
			'Epsilon',
			'Gamma p',
		] );
		const others = ( list: string[] ) => list.filter( text => ! text.startsWith( 'Beta' ) );
		const betaOf = ( list: string[] ) => list.find( text => text.startsWith( 'Beta' ) ) ?? '';
		const typed = betaOf( blocks ).replace( ' B offline', '' );

		// B undoes its offline edit and some typing, then redoes all of it.
		// Only its own paragraph changes.
		await moveHistory( b, 'undo', 6 );
		const undone = await expectSameContent( [ a, b, c ] );
		expect( occurrences( undone, 'B offline' ) ).toBe( 0 );
		// Levels from before B went offline are undone too.
		const undoneBeta = betaOf( await blocksOf( a ) );
		expect(
			typed.startsWith( undoneBeta ) && undoneBeta.length < typed.length,
			`${ typed } -> ${ undoneBeta }`
		).toBe( true );
		expect( undoneBeta.startsWith( 'Beta paragraph.' ) ).toBe( true );
		expect( others( await blocksOf( a ) ) ).toEqual( others( blocks ) );

		await moveHistory( b, 'redo', 6 );
		expect( await expectSameContent( [ a, b, c ] ) ).toBe( content );
		expect( count( b.tap, 'in', 'replace' ) ).toBe( 1 );
		await expectNoDisconnectNotice( b );
	} );

	test( 'asks a tab that comes back after the grace period to reload, keeping its content', async ( {
		browser,
		page,
	} ) => {
		const graceSeconds = Number( process.env.ROTATION_BRIDGE_SECONDS );
		test.skip(
			! ( graceSeconds > 0 && graceSeconds <= 60 ),
			'Set ROTATION_BRIDGE_SECONDS to the server’s VIP_RTC_WS_ROTATION_BRIDGE_SECONDS, at most 60.'
		);
		const [ a, b, c ] = await missRotationWithBlockChanges( browser, page );
		await b.page.waitForTimeout( ( graceSeconds + 2 ) * 1000 );
		await expectFallback( a, b, c );
	} );

	test( 'asks a tab that comes back after a server restart in the grace period to reload, keeping its content', async ( {
		browser,
		page,
	} ) => {
		test.skip( ! WS_RESTART_COMMAND, 'Set WS_RESTART_COMMAND to restart the WebSocket server.' );
		const [ a, b, c ] = await missRotationWithBlockChanges( browser, page );
		const welcomes = count( a.tap, 'in', 'welcome' );
		await run( WS_RESTART_COMMAND as string );
		await expect
			.poll( () => count( a.tap, 'in', 'welcome' ), { timeout: ROTATION_WAIT_MS } )
			.toBeGreaterThan( welcomes );
		await expectFallback( a, b, c );
	} );

	/**
	 * B comes back when the room no longer has the previous document. Its
	 * offline edit is not in the room, so it keeps it and asks to reload, and
	 * the others' content stays as it was.
	 */
	async function expectFallback( a: Tab, b: Tab, c: Tab ): Promise< void > {
		const before = await expectSameContent( [ a, c ] );
		b.tap.blocked = false;
		await expect( b.page.getByText( /refresh the page/i ) ).toBeVisible( { timeout: 60_000 } );
		const kept = await contentOf( b );
		expect( occurrences( kept, 'B offline' ) ).toBe( 1 );
		expectEachTokenOnce( kept, 'bw', 20 );
		expect( count( b.tap, 'in', 'replace' ) ).toBe( 0 );
		await a.page.waitForTimeout( 1000 );
		expect( await expectSameContent( [ a, c ] ) ).toBe( before );
		expect( occurrences( before, 'B offline' ) ).toBe( 0 );
		for ( const part of [ 'C added block.', 'C later block.', 'C edit' ] ) {
			expect( occurrences( before, part ), part ).toBe( 1 );
		}
		await expectNoDisconnectNotice( a );
	}

	test( 'keeps an undo pressed while the new document is on its way', async ( {
		browser,
		page,
	} ) => {
		const a = await openEditor( 'admin', page.context(), postId );
		const b = await openEditor( 'editor-b', await login( browser, 'editor-b', password ), postId );
		tabs.push( b );
		await clickParagraph( b, 'Beta paragraph.' );
		await b.page.keyboard.type( ' B before.' );
		await expectSameContent( [ a, b ] );

		// The server commits and sends B the new document, which B gets
		// only after it undoes its edit.
		b.tap.delayIncomingFrom = 'replace';
		await churn( a, 0, 400 );
		await waitForEvent( b, 'in', 'replace' );
		await clickParagraph( b, 'B before.' );
		await b.page.keyboard.press( 'ControlOrMeta+z' );
		// B still holds, so the undo waits, and applies on the new document.
		b.tap.flush();
		await expect.poll( async () => occurrences( await contentOf( b ), 'B before.' ) ).toBe( 0 );

		await expect.poll( async () => occurrences( await contentOf( a ), 'B before.' ) ).toBe( 0 );
		let content = await expectSameContent( [ a, b ] );
		expect( occurrences( content, 'Churned paragraph.' ) ).toBe( 1 );
		expect( occurrences( content, 'Beta paragraph.' ) ).toBe( 1 );
		await expectNoDisconnectNotice( b );

		// B keeps editing on the new document.
		await clickParagraph( b, 'Beta paragraph.' );
		await b.page.keyboard.type( ' B after.' );
		content = await expectSameContent( [ a, b ] );
		expect( occurrences( content, 'B after.' ) ).toBe( 1 );
	} );

	test( 'recovers a tab that cannot load the new document once', async ( { browser, page } ) => {
		const a = await openEditor( 'admin', page.context(), postId );
		const b = await openEditor( 'editor-b', await login( browser, 'editor-b', password ), postId );
		tabs.push( b );
		// B gets a document that it refuses, the first time only.
		b.tap.rewriteIncoming = {
			kind: 'replace',
			rewrite: payload => {
				b.tap.rewriteIncoming = undefined;
				return unusableReplacement( payload );
			},
		};

		await churn( a, 0, 400 );
		await waitForEvent( b, 'in', 'replace' );
		// B keeps its document, and keeps editing.
		await clickParagraph( b, 'Beta paragraph.' );
		await b.page.keyboard.type( ' typed after the failure', { delay: 20 } );

		// B connects again, the server takes its edits and sends the document again.
		await expect.poll( () => count( b.tap, 'in', 'replace' ), { timeout: 30_000 } ).toBe( 2 );
		const content = await expectSameContent( [ a, b ] );
		expect( occurrences( content, 'typed after the failure' ) ).toBe( 1 );
		expect( occurrences( content, 'Churned paragraph.' ) ).toBe( 1 );
		await expectNoDisconnectNotice( b );
	} );

	test( 'asks to reload, keeping the content, when a tab keeps failing to load the new document', async ( {
		browser,
		page,
	} ) => {
		const a = await openEditor( 'admin', page.context(), postId );
		const b = await openEditor( 'editor-b', await login( browser, 'editor-b', password ), postId );
		tabs.push( b );
		b.tap.rewriteIncoming = { kind: 'replace', rewrite: unusableReplacement };

		await churn( a, 0, 400 );
		await waitForEvent( b, 'in', 'replace' );
		await clickParagraph( b, 'Beta paragraph.' );
		await b.page.keyboard.type( ' kept for the reload', { delay: 20 } );

		await expect( b.page.getByText( /refresh the page/i ) ).toBeVisible( { timeout: 60_000 } );
		expect( count( b.tap, 'in', 'replace' ) ).toBe( 3 );
		expect( occurrences( await contentOf( b ), 'kept for the reload' ) ).toBe( 1 );
		// The tab stopped: no more connections.
		const hellos = count( b.tap, 'out', 'hello' );
		await b.page.waitForTimeout( 5000 );
		expect( count( b.tap, 'out', 'hello' ) ).toBe( hellos );
		// The edits the server took reached the other tab.
		await expect
			.poll( async () => occurrences( await contentOf( a ), 'kept for the reload' ) )
			.toBe( 1 );
	} );

	test( 'asks a tab without rotation to reload in a rotated room, without retrying', async ( {
		browser,
		page,
	} ) => {
		const a = await openEditor( 'admin', page.context(), postId );
		await churn( a, 0, 400 );
		await waitForEvent( a, 'in', 'replace' );

		// A tab that says nothing about rotation, as an older plugin.
		const context = await login( browser, 'editor-b', password );
		const legacyPage = await context.newPage();
		const tap = await tapWebSockets( legacyPage );
		tap.dropOutgoing.add( 'hello' );
		tabs.push( {
			name: 'legacy',
			context,
			page: legacyPage,
			editor: new Editor( { page: legacyPage } ),
			tap,
		} );
		await legacyPage.goto( `/wp-admin/post.php?post=${ postId }&action=edit` );

		await expect( legacyPage.getByText( /refresh the page/i ) ).toBeVisible( { timeout: 30_000 } );
		const hellos = count( tap, 'out', 'hello' );
		await legacyPage.waitForTimeout( 5000 );
		expect( count( tap, 'out', 'hello' ) ).toBe( hellos );
		await expectNoDisconnectNotice( a );
	} );

	test( 'keeps unsaved edits of a rotated post when every tab closes', async ( {
		browser,
		page,
	} ) => {
		const a = await openEditor(
			'admin',
			await browser.newContext( { storageState: await page.context().storageState() } ),
			postId
		);
		tabs.push( a );
		await churn( a, 0, 400 );
		await waitForEvent( a, 'in', 'replace' );
		await clickParagraph( a, 'Beta paragraph.' );
		await a.page.keyboard.type( ' unsaved after rotation', { delay: 20 } );
		await expect
			.poll( async () => occurrences( await contentOf( a ), 'unsaved after rotation' ) )
			.toBe( 1 );
		// Let the edit reach the server, then close without saving.
		await a.page.waitForTimeout( 1000 );
		await a.page.close();
		// The rotation persisted nothing, so a peer cannot load a document
		// that disagrees with the saved post (F2).
		expect( readPersistedDoc( postId )?.generation ?? 0 ).toBe( 0 );

		const reopened = await openEditor( 'reopened', a.context, postId );
		await expect
			.poll( async () => occurrences( await contentOf( reopened ), 'unsaved after rotation' ), {
				timeout: 15_000,
			} )
			.toBe( 1 );
		const content = await contentOf( reopened );
		expect( occurrences( content, 'Churned paragraph.' ) ).toBe( 1 );
		expect( occurrences( content, 'Beta paragraph.' ) ).toBe( 1 );
		// It stays: no write of the saved post over it.
		await reopened.page.waitForTimeout( 2000 );
		expect( await contentOf( reopened ) ).toBe( content );
		await expectNoDisconnectNotice( reopened );
	} );
	async function openTabs( browser: Browser, page: Page, total: number ): Promise< Tab[] > {
		const opened = [ await openEditor( 'admin', page.context(), postId ) ];
		for ( const name of [ 'editor-b', 'editor-c', 'editor-d', 'editor-e' ].slice( 0, total - 1 ) ) {
			const tab = await openEditor( name, await login( browser, name, password ), postId );
			tabs.push( tab );
			opened.push( tab );
		}
		for ( const tab of opened ) {
			await expectPresence( tab, total );
		}
		return opened;
	}

	/** Record from now on whether the notice for a long hold shows in a tab. */
	const watchHoldNotice = ( tab: Tab ): Promise< void > =>
		tab.page.evaluate( () => {
			const { select, subscribe } = ( window as any ).wp.data;
			( window as any ).__holdNoticeShown = 0;
			subscribe( () => {
				const shown = select( 'core/notices' )
					.getNotices()
					.some( ( notice: any ) => notice.id === 'vip-rtc/document-rotation-hold' );
				if ( shown ) {
					( window as any ).__holdNoticeShown += 1;
				}
			} );
		} );
	const holdNoticeShown = ( tab: Tab ): Promise< number > =>
		tab.page.evaluate( () => ( window as any ).__holdNoticeShown as number );

	test( 'shows a notice while a hold lasts, without taking the focus, and removes it', async ( {
		browser,
		page,
	} ) => {
		const [ a, b ] = ( await openTabs( browser, page, 2 ) ) as [ Tab, Tab ];
		await watchHoldNotice( b );
		// The leader answers the hold late, so every tab holds for a while.
		a.tap.latency = ( direction, kind ) => ( direction === 'out' && kind === 'held' ? 2000 : 0 );
		await churn( a, 0, 400 );
		await waitForEvent( b, 'in', 'hold' );
		await clickParagraph( b, 'Beta paragraph.' );
		await b.page.keyboard.type( ' held', { delay: 20 } );
		const notice = b.page.locator( '.components-snackbar', { hasText: 'Syncing your changes…' } );
		await expect( notice ).toBeVisible();
		// Announced politely, and the caret stays in the paragraph.
		await expect( b.page.locator( '#a11y-speak-polite' ) ).toContainText( 'Syncing your changes…' );
		expect( await b.page.evaluate( () => document.activeElement?.tagName === 'IFRAME' ) ).toBe(
			true
		);
		await waitForEvent( b, 'in', 'replace' );
		await expect( notice ).toHaveCount( 0 );
		// A slow but healthy rotation finishes within the timeout.
		expect( count( b.tap, 'in', 'release' ) ).toBe( 0 );
		a.tap.latency = undefined;
		await b.page.keyboard.type( ' and after', { delay: 20 } );
		const content = await expectSameContent( [ a, b ] );
		expect( occurrences( content, 'Beta paragraph. held and after' ) ).toBe( 1 );
		await expect( notice ).toHaveCount( 0 );
		expect( await holdNoticeShown( b ) ).toBeGreaterThan( 0 );
	} );

	test( 'shows no notice for a hold of usual length', async ( { browser, page } ) => {
		const all = await openTabs( browser, page, 2 );
		await Promise.all( all.map( watchHoldNotice ) );
		await churn( all[ 0 ] as Tab, 0, 400 );
		await Promise.all( all.map( tab => waitForEvent( tab, 'in', 'replace' ) ) );
		await expectSameContent( all );
		await ( all[ 0 ] as Tab ).page.waitForTimeout( 1000 );
		for ( const tab of all ) {
			expect( await holdNoticeShown( tab ) ).toBe( 0 );
		}
	} );

	test( 'keeps every keystroke of five users typing through each phase, with a paste and a bulk delete', async ( {
		browser,
		page,
	} ) => {
		const all = await openTabs( browser, page, 5 );
		const [ a, ...typists ] = all as [ Tab, ...Tab[] ];
		const prefixes = [ 'bw', 'cw', 'dw', 'ew' ];
		await appendParagraphs( a, [
			...prefixes.map( prefix => `Para ${ prefix }.` ),
			...Array.from( { length: 20 }, ( _, index ) => `Doomed ${ index }.` ),
		] );
		await expectSameContent( all );

		// Every phase lasts: the leader's rebuilt document waits, and so does
		// each tab's new document.
		a.tap.latency = ( direction, kind ) => ( direction === 'out' && kind === 'rebuilt' ? 1500 : 0 );
		typists.forEach( ( tab, index ) => {
			tab.tap.latency = ( direction, kind ) =>
				direction === 'in' && kind === 'replace' ? 500 * ( index + 1 ) : 0;
		} );
		// D pastes a large block when it is held, and E deletes many blocks
		// when its new document arrives.
		const pasted = Array.from(
			{ length: 150 },
			( _, index ) => `<p>Pasted ${ index } ${ 'lorem '.repeat( 30 ) }</p>`
		).join( '' );
		let paste: Promise< void > | null = null;
		let bulkDelete: Promise< void > | null = null;
		( typists[ 2 ] as Tab ).tap.onEvent = ( direction, kind ) => {
			if ( direction === 'in' && kind === 'hold' && ! paste ) {
				paste = ( typists[ 2 ] as Tab ).page.evaluate( html => {
					const { dispatch, select } = ( window as any ).wp.data;
					const blocks = ( window as any ).wp.blocks.pasteHandler( { HTML: html, mode: 'BLOCKS' } );
					dispatch( 'core/block-editor' ).insertBlocks(
						blocks,
						select( 'core/block-editor' ).getBlockCount(),
						undefined,
						false
					);
				}, pasted );
			}
		};
		( typists[ 3 ] as Tab ).tap.onEvent = ( direction, kind ) => {
			if ( direction === 'in' && kind === 'replace' && ! bulkDelete ) {
				bulkDelete = ( typists[ 3 ] as Tab ).page.evaluate( () => {
					const { dispatch, select } = ( window as any ).wp.data;
					const doomed = select( 'core/block-editor' )
						.getBlocks()
						.filter( ( block: any ) => String( block.attributes.content ).startsWith( 'Doomed' ) )
						.map( ( block: any ) => block.clientId );
					dispatch( 'core/block-editor' ).removeBlocks( doomed, false );
				} );
			}
		};

		const rotatedBefore = await rotations( 'rotated' );
		const typing = Promise.all(
			typists.map( ( tab, index ) =>
				typeTokens( tab, `Para ${ prefixes[ index ] }.`, prefixes[ index ] as string, 120 )
			)
		);
		await a.page.waitForTimeout( 500 );
		await churn( a, 0, 400 );
		await typing;
		await expect
			.poll( () => rotations( 'rotated' ), { timeout: ROTATION_WAIT_MS } )
			.toBeGreaterThan( rotatedBefore );
		await expect.poll( () => paste !== null && bulkDelete !== null ).toBe( true );
		await paste;
		await bulkDelete;
		for ( const tab of all ) {
			tab.tap.latency = undefined;
			tab.tap.onEvent = undefined;
		}

		const content = await expectSameContent( all );
		prefixes.forEach( prefix => expectEachTokenOnce( content, prefix, 120 ) );
		expect( occurrences( content, 'Churned paragraph.' ) ).toBe( 1 );
		for ( let index = 0; index < 150; index++ ) {
			expect( content.match( tokenPattern( `Pasted ${ index }` ) )?.length ?? 0 ).toBe( 1 );
		}
		expect( occurrences( content, 'Doomed' ) ).toBe( 0 );
		for ( const tab of all ) {
			expect( count( tab.tap, 'in', 'replace' ) ).toBe( 1 );
			await expectNoDisconnectNotice( tab );
		}

		// Undo and redo storms through a second rotation.
		const stormed = content;
		const storms = Promise.all(
			typists.map( async tab => {
				for ( let step = 0; step < 15; step++ ) {
					await tab.page.keyboard.press( 'ControlOrMeta+z' );
					await tab.page.waitForTimeout( 60 );
				}
				for ( let step = 0; step < 15; step++ ) {
					await tab.page.keyboard.press( 'ControlOrMeta+Shift+z' );
					await tab.page.waitForTimeout( 60 );
				}
			} )
		);
		// The same paragraph as before, so that the other content stays.
		await churn( a, 0, 1500 );
		await storms;
		await expect
			.poll( () => count( a.tap, 'in', 'replace' ), { timeout: ROTATION_WAIT_MS } )
			.toBe( 2 );
		const after = await expectSameContent( all );
		prefixes.forEach( prefix => expectEachTokenOnce( after, prefix, 120 ) );
		expect( after.replace( /Churn[^<]*|Churned paragraph\./g, '' ) ).toBe(
			stormed.replace( /Churn[^<]*|Churned paragraph\./g, '' )
		);
	} );

	for ( const [ action, phase, who ] of [
		[ 'cut', 'hold', 'b' ],
		[ 'cut', 'rebuild', 'a' ],
		[ 'cut', 'replace', 'b' ],
		[ 'cut', 'replace', 'a' ],
		[ 'restart', 'rebuild', 'a' ],
		[ 'crash', 'hold', 'b' ],
		[ 'crash', 'rebuild', 'a' ],
		[ 'crash', 'replace', 'b' ],
	] as const ) {
		const what = {
			cut: 'reconnects with a new token',
			restart: 'the server restarts',
			crash: 'the room worker fails',
		}[ action ];
		const title =
			action === 'cut'
				? `keeps every edit when ${ who === 'a' ? 'the leader' : 'a tab' } ${ what } at ${ phase }`
				: `keeps every edit when ${ what } at ${ phase }, seen by ${
						who === 'a' ? 'the leader' : 'a tab'
				  }`;
		test( title, async ( { browser, page } ) => {
			const command = { cut: '', restart: WS_RESTART_COMMAND, crash: WS_CRASH_WORKER_COMMAND }[
				action
			];
			test.skip( action !== 'cut' && ! command, `Set the command to ${ action } the server.` );
			const [ a, b ] = ( await openTabs( browser, page, 2 ) ) as [ Tab, Tab ];
			const target = who === 'a' ? a : b;
			// The phase lasts long enough for the failure to land in it.
			const slow = {
				hold: [ 'out', 'held' ],
				rebuild: [ 'out', 'rebuilt' ],
				replace: [ 'in', 'replace' ],
			}[ phase ];
			target.tap.latency = ( direction, kind ) =>
				direction === slow[ 0 ] && kind === slow[ 1 ] ? 1500 : 0;
			let done: Promise< void > | null = null;
			target.tap.onEvent = ( direction, kind ) => {
				if ( direction === 'in' && kind === phase && ! done ) {
					done = action === 'cut' ? cutConnection( target ) : run( command as string );
				}
			};
			const typing = typeTokens( b, 'Beta paragraph.', 'bw', 100 );
			await b.page.waitForTimeout( 300 );
			await churn( a, 0, 400 );
			await expect.poll( () => done !== null, { timeout: ROTATION_WAIT_MS } ).toBe( true );
			await done;
			target.tap.onEvent = undefined;
			target.tap.latency = undefined;
			await typing;
			await b.page.keyboard.type( ' and after it', { delay: 20 } );

			const content = await expectSameContent( [ a, b ] );
			expectEachTokenOnce( content, 'bw', 100 );
			expect( occurrences( content, 'and after it' ) ).toBe( 1 );
			expect( occurrences( content, 'Churned paragraph.' ) ).toBe( 1 );
			expect( occurrences( content, 'Beta paragraph.' ) ).toBe( 1 );
			for ( const tab of [ a, b ] ) {
				await expectNoDisconnectNotice( tab );
			}
			// A new tab loads what the server has.
			const fresh = await openEditor( 'fresh', a.context, postId );
			expect( await expectSameContent( [ a, b, fresh ] ) ).toBe( content );
		} );
	}

	test( 'asks a tab to reload, keeping its content, when the server restarts before it got the new document', async ( {
		browser,
		page,
	} ) => {
		test.skip( ! WS_RESTART_COMMAND, 'Set WS_RESTART_COMMAND to restart the WebSocket server.' );
		const [ a, b ] = ( await openTabs( browser, page, 2 ) ) as [ Tab, Tab ];
		// B's new document stays on its way until the server restarts, and B
		// stays offline until A filled the new room with its document.
		b.tap.latency = ( direction, kind ) =>
			direction === 'in' && kind === 'replace' ? 60_000 : 0;
		let restart: Promise< void > | null = null;
		b.tap.onEvent = ( direction, kind ) => {
			if ( direction === 'in' && kind === 'replace' && ! restart ) {
				b.tap.blocked = true;
				restart = run( WS_RESTART_COMMAND as string );
			}
		};
		await churn( a, 0, 400 );
		await waitForEvent( b, 'in', 'hold' );
		// A's changes cleared B's selection.
		await clickParagraph( b, 'Beta paragraph.' );
		await b.page.keyboard.type( ' typed while held', { delay: 20 } );
		await expect.poll( () => restart !== null, { timeout: ROTATION_WAIT_MS } ).toBe( true );
		await restart;
		const welcomes = count( a.tap, 'in', 'welcome' );
		await expect
			.poll( () => count( a.tap, 'in', 'welcome' ), { timeout: ROTATION_WAIT_MS } )
			.toBeGreaterThan( welcomes );
		await a.page.waitForTimeout( 2000 );
		b.tap.onEvent = undefined;
		b.tap.latency = undefined;
		b.tap.blocked = false;

		// The restarted room has A's document, which may not have B's held
		// edits. B keeps them in the editor, and asks the user to reload.
		await expect( b.page.getByText( /refresh the page/i ) ).toBeVisible( { timeout: 60_000 } );
		const kept = await contentOf( b );
		expect( occurrences( kept, 'typed while held' ) ).toBe( 1 );
		expect( occurrences( kept, 'Churned paragraph.' ) ).toBe( 1 );

		// A keeps editing, and a new tab loads what the server has.
		await clickParagraph( a, 'Gamma paragraph.' );
		await a.page.keyboard.type( ' after the restart', { delay: 20 } );
		await expectNoDisconnectNotice( a );
		const fresh = await openEditor( 'fresh', a.context, postId );
		const content = await expectSameContent( [ a, fresh ] );
		expect( occurrences( content, 'after the restart' ) ).toBe( 1 );
		expect( occurrences( content, 'Churned paragraph.' ) ).toBe( 1 );
		expect( occurrences( content, 'Beta paragraph.' ) ).toBe( 1 );
	} );

	test( 'releases everyone when the leader tab is frozen, and the leader catches up', async ( {
		browser,
		page,
	} ) => {
		const [ a, b ] = ( await openTabs( browser, page, 2 ) ) as [ Tab, Tab ];
		// A frozen or sleeping tab runs no script, and its socket stays open.
		// A long task in the page does the same: the tab's messages wait.
		let frozen: Promise< unknown > | null = null;
		// The page gets `hold` while it is frozen.
		a.tap.latency = ( direction, kind ) => ( direction === 'in' && kind === 'hold' ? 1000 : 0 );
		a.tap.onEvent = ( direction, kind ) => {
			if ( direction === 'in' && kind === 'hold' && ! frozen ) {
				frozen = a.page
					.evaluate( () => {
						const end = Date.now() + 14_000;
						while ( Date.now() < end ) {
							// Freeze the page.
						}
					} )
					.catch( () => {} );
			}
		};
		await churn( a, 0, 400 );
		await expect.poll( () => frozen !== null, { timeout: ROTATION_WAIT_MS } ).toBe( true );
		await typeTokens( b, 'Beta paragraph.', 'bw', 30 );
		await waitForEvent( b, 'in', 'release', 20_000 );
		await typeTokens( b, 'Beta paragraph.', 'xw', 10 );
		await frozen;
		a.tap.onEvent = undefined;
		a.tap.latency = undefined;
		expect( count( b.tap, 'in', 'replace' ) ).toBe( 0 );

		const content = await expectSameContent( [ a, b ] );
		expectEachTokenOnce( content, 'bw', 30 );
		expectEachTokenOnce( content, 'xw', 10 );
		await clickParagraph( a, 'Churned paragraph.' );
		await a.page.keyboard.type( ' A is back' );
		expect( occurrences( await expectSameContent( [ a, b ] ), 'A is back' ) ).toBe( 1 );
		for ( const tab of [ a, b ] ) {
			await expectNoDisconnectNotice( tab );
		}
	} );

	test( 'keeps every edit with slow and uneven connections', async ( { browser, page } ) => {
		const all = await openTabs( browser, page, 3 );
		const [ a, b, c ] = all as [ Tab, Tab, Tab ];
		let seed = 7;
		const jitter = () => {
			seed = ( seed * 1103515245 + 12345 ) % 2147483648;
			return 50 + ( seed % 350 );
		};
		all.forEach( tab => {
			tab.tap.latency = jitter;
		} );
		const typing = Promise.all( [
			typeTokens( b, 'Beta paragraph.', 'bw', 80 ),
			typeTokens( c, 'Gamma paragraph.', 'cw', 80 ),
		] );
		await churn( a, 0, 400 );
		await typing;
		await Promise.all( all.map( tab => waitForEvent( tab, 'in', 'replace' ) ) );
		const content = await expectSameContent( all );
		expectEachTokenOnce( content, 'bw', 80 );
		expectEachTokenOnce( content, 'cw', 80 );
		expect( occurrences( content, 'Churned paragraph.' ) ).toBe( 1 );
		for ( const tab of all ) {
			await expectNoDisconnectNotice( tab );
		}
	} );

	for ( const phase of [ 'hold', 'replace' ] ) {
		test( `saves the post during a rotation, at ${ phase }`, async ( { browser, page } ) => {
			const [ a, b ] = ( await openTabs( browser, page, 2 ) ) as [ Tab, Tab ];
			let saved: Promise< void > | null = null;
			b.tap.onEvent = ( direction, kind ) => {
				if ( direction === 'in' && kind === phase && ! saved ) {
					// Through the store: the Save button would take the focus from the paragraph.
					saved = savePost( b );
				}
			};
			const typing = typeTokens( b, 'Beta paragraph.', 'bw', 60 );
			await churn( a, 0, 400 );
			await expect.poll( () => saved !== null, { timeout: ROTATION_WAIT_MS } ).toBe( true );
			await saved;
			await typing;
			b.tap.onEvent = undefined;
			await waitForEvent( b, 'in', 'replace' );
			const content = await expectSameContent( [ a, b ] );
			expectEachTokenOnce( content, 'bw', 60 );

			// Save again, close every tab, and open the post again.
			await a.editor.saveDraft();
			await expect
				.poll( () => readPersistedDoc( postId )?.generation, { timeout: 15_000 } )
				.toBe( 1 );
			await b.context.close();
			tabs.splice( tabs.indexOf( b ), 1 );
			await a.page.close();
			const reopened = await openEditor( 'reopened', page.context(), postId );
			expect( await expectSameContent( [ reopened ] ) ).toBe( content );
		} );
	}

	test( 'rotates again and again while the document grows', async ( { browser, page } ) => {
		const [ a, b ] = ( await openTabs( browser, page, 2 ) ) as [ Tab, Tab ];
		const typing = typeTokens( b, 'Beta paragraph.', 'bw', 250, 25 );
		for ( let round = 1; round <= 3; round++ ) {
			await churn( a, 0, 400 );
			await expect
				.poll( () => count( a.tap, 'in', 'replace' ), { timeout: ROTATION_WAIT_MS } )
				.toBe( round );
			await appendParagraphs( a, [ `Round ${ round } ${ 'grow '.repeat( 200 ) }` ] );
			// The cooldown.
			await a.page.waitForTimeout( 5500 );
		}
		await typing;
		const content = await expectSameContent( [ a, b ] );
		expectEachTokenOnce( content, 'bw', 250 );
		for ( let round = 1; round <= 3; round++ ) {
			expect( occurrences( content, `Round ${ round } ` ) ).toBe( 1 );
		}
		await a.editor.saveDraft();
		await expect
			.poll( () => readPersistedDoc( postId )?.generation, { timeout: 15_000 } )
			.toBe( 3 );
	} );

	test( 'rotates a document over 1 MiB', async ( { browser, page } ) => {
		const [ a, b ] = ( await openTabs( browser, page, 2 ) ) as [ Tab, Tab ];
		await appendParagraphs(
			a,
			Array.from( { length: 600 }, ( _, index ) => `Large ${ index } ${ 'x'.repeat( 2000 ) }` )
		);
		await expectSameContent( [ a, b ] );
		const typing = typeTokens( b, 'Beta paragraph.', 'bw', 60 );
		await churn( a, 0, 400 );
		await typing;
		await Promise.all( [ a, b ].map( tab => waitForEvent( tab, 'in', 'replace' ) ) );
		const content = await expectSameContent( [ a, b ] );
		expect( content.length ).toBeGreaterThan( 1024 * 1024 );
		expectEachTokenOnce( content, 'bw', 60 );
		for ( let index = 0; index < 600; index++ ) {
			expect( content.match( tokenPattern( `Large ${ index }` ) )?.length ?? 0 ).toBe( 1 );
		}
		for ( const tab of [ a, b ] ) {
			await expectNoDisconnectNotice( tab );
		}
	} );

	test( 'rotates two posts at once on the same worker', async ( {
		browser,
		page,
		requestUtils,
	} ) => {
		const other = await requestUtils.createPost( {
			date_gmt: new Date().toISOString(),
			title: 'Other',
			status: 'draft',
			content:
				'<!-- wp:paragraph --><p>Other alpha.</p><!-- /wp:paragraph --><!-- wp:paragraph --><p>Other beta.</p><!-- /wp:paragraph -->',
		} );
		const bContext = await login( browser, 'editor-b', password );
		const first = [
			await openEditor( 'admin-1', page.context(), postId ),
			await openEditor( 'b-1', bContext, postId ),
		] as [ Tab, Tab ];
		const second = [
			await openEditor( 'admin-2', page.context(), other.id ),
			await openEditor( 'b-2', bContext, other.id ),
		] as [ Tab, Tab ];
		tabs.push( first[ 1 ], second[ 1 ] );
		const typing = Promise.all( [
			typeTokens( first[ 1 ], 'Beta paragraph.', 'fw', 60 ),
			typeTokens( second[ 1 ], 'Other beta.', 'sw', 60 ),
		] );
		await Promise.all( [ churn( first[ 0 ], 0, 400 ), churn( second[ 0 ], 0, 400 ) ] );
		await typing;
		await Promise.all( [ ...first, ...second ].map( tab => waitForEvent( tab, 'in', 'replace' ) ) );
		const one = await expectSameContent( first );
		const two = await expectSameContent( second );
		expectEachTokenOnce( one, 'fw', 60 );
		expectEachTokenOnce( two, 'sw', 60 );
		expect( one ).not.toContain( 'sw0' );
		expect( two ).not.toContain( 'fw0' );
		expect( occurrences( one, 'Beta paragraph.' ) ).toBe( 1 );
		expect( occurrences( two, 'Other beta.' ) ).toBe( 1 );
		expect( occurrences( one, 'Churned paragraph.' ) ).toBe( 1 );
		expect( occurrences( two, 'Churned paragraph.' ) ).toBe( 1 );
	} );
	test( 'releases the old documents of a tab after rotations', async ( { page } ) => {
		// Four rotations, each after a large history.
		test.setTimeout( 300_000 );
		const a = await openEditor( 'admin', page.context(), postId );
		const cdp = await a.context.newCDPSession( a.page );
		const heap = async () => {
			await cdp.send( 'HeapProfiler.collectGarbage' );
			await cdp.send( 'HeapProfiler.collectGarbage' );
			return ( await cdp.send( 'Runtime.getHeapUsage' ) ).usedSize;
		};
		const sizes: number[] = [];
		for ( let round = 1; round <= 4; round++ ) {
			// Each round leaves a large history, which a rotation removes. The
			// server rotates only once the document doubled since the size it
			// measured after the last rotation, so churn until one more comes.
			const before = count( a.tap, 'in', 'replace' );
			for ( let chunk = 0; chunk < 12 && count( a.tap, 'in', 'replace' ) === before; chunk++ ) {
				await churn( a, round % 3, 500 );
				await a.page.waitForTimeout( 1000 );
			}
			await expect
				.poll( () => count( a.tap, 'in', 'replace' ), { timeout: ROTATION_WAIT_MS } )
				.toBeGreaterThan( before );
			await a.page.waitForTimeout( 6000 );
			sizes.push( await heap() );
		}
		// eslint-disable-next-line no-console
		console.log(
			`heap after each rotation (MB): ${ sizes
				.map( size => ( size / 1048576 ).toFixed( 1 ) )
				.join( ', ' ) }`
		);
		// Each round's history is several MB in memory. A tab that kept its old
		// documents would grow by that much with each rotation.
		expect( ( sizes[ 3 ] as number ) - ( sizes[ 1 ] as number ) ).toBeLessThan( 4 * 1048576 );
	} );

	// Baselines without a rotation, for the stress tests above. Run them with a
	// server whose rotation threshold cannot be reached.
	test.describe( 'baseline', () => {
		test.skip( ! process.env.BASELINE, 'Set BASELINE to run the baselines.' );

		test( 'baseline: five users typing, with a paste and a bulk delete', async ( {
			browser,
			page,
		} ) => {
			const all = await openTabs( browser, page, 5 );
			const [ a, ...typists ] = all as [ Tab, ...Tab[] ];
			const prefixes = [ 'bw', 'cw', 'dw', 'ew' ];
			await appendParagraphs( a, [
				...prefixes.map( prefix => `Para ${ prefix }.` ),
				...Array.from( { length: 20 }, ( _, index ) => `Doomed ${ index }.` ),
			] );
			await expectSameContent( all );
			const typing = Promise.all(
				typists.map( ( tab, index ) =>
					typeTokens( tab, `Para ${ prefixes[ index ] }.`, prefixes[ index ] as string, 120 )
				)
			);
			await a.page.waitForTimeout( 1500 );
			await churn( a, 0, 400 );
			await ( typists[ 2 ] as Tab ).page.evaluate(
				html => {
					const { dispatch, select } = ( window as any ).wp.data;
					const blocks = ( window as any ).wp.blocks.pasteHandler( { HTML: html, mode: 'BLOCKS' } );
					dispatch( 'core/block-editor' ).insertBlocks(
						blocks,
						select( 'core/block-editor' ).getBlockCount(),
						undefined,
						false
					);
				},
				Array.from(
					{ length: 150 },
					( _, index ) => `<p>Pasted ${ index } ${ 'lorem '.repeat( 30 ) }</p>`
				).join( '' )
			);
			await ( typists[ 3 ] as Tab ).page.evaluate( () => {
				const { dispatch, select } = ( window as any ).wp.data;
				const doomed = select( 'core/block-editor' )
					.getBlocks()
					.filter( ( block: any ) => String( block.attributes.content ).startsWith( 'Doomed' ) )
					.map( ( block: any ) => block.clientId );
				dispatch( 'core/block-editor' ).removeBlocks( doomed, false );
			} );
			await typing;
			const content = await expectSameContent( all );
			prefixes.forEach( prefix => expectEachTokenOnce( content, prefix, 120 ) );

			// The same undo and redo storms, without a rotation.
			const storms = Promise.all(
				typists.map( async tab => {
					for ( let step = 0; step < 15; step++ ) {
						await tab.page.keyboard.press( 'ControlOrMeta+z' );
						await tab.page.waitForTimeout( 60 );
					}
					for ( let step = 0; step < 15; step++ ) {
						await tab.page.keyboard.press( 'ControlOrMeta+Shift+z' );
						await tab.page.waitForTimeout( 60 );
					}
				} )
			);
			await churn( a, 0, 1500 );
			await storms;
			const after = await expectSameContent( all );
			prefixes.forEach( prefix => expectEachTokenOnce( after, prefix, 120 ) );
			expect( count( a.tap, 'in', 'hold' ) ).toBe( 0 );
		} );

		test( 'baseline: saving while typing', async ( { browser, page } ) => {
			const [ a, b ] = ( await openTabs( browser, page, 2 ) ) as [ Tab, Tab ];
			const typing = typeTokens( b, 'Beta paragraph.', 'bw', 60 );
			await churn( a, 0, 400 );
			await savePost( b );
			await typing;
			const content = await expectSameContent( [ a, b ] );
			expectEachTokenOnce( content, 'bw', 60 );
			expect( count( a.tap, 'in', 'hold' ) ).toBe( 0 );
		} );

		test( 'baseline: slow and uneven connections', async ( { browser, page } ) => {
			const all = await openTabs( browser, page, 3 );
			const [ a, b, c ] = all as [ Tab, Tab, Tab ];
			let seed = 7;
			all.forEach( tab => {
				tab.tap.latency = () => {
					seed = ( seed * 1103515245 + 12345 ) % 2147483648;
					return 50 + ( seed % 350 );
				};
			} );
			const typing = Promise.all( [
				typeTokens( b, 'Beta paragraph.', 'bw', 80 ),
				typeTokens( c, 'Gamma paragraph.', 'cw', 80 ),
			] );
			await churn( a, 0, 400 );
			await typing;
			const content = await expectSameContent( all );
			expectEachTokenOnce( content, 'bw', 80 );
			expectEachTokenOnce( content, 'cw', 80 );
			expect( count( a.tap, 'in', 'hold' ) ).toBe( 0 );
		} );
	} );
} );
