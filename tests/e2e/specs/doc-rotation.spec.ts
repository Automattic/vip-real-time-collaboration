/**
 * Document rotation in real editors.
 *
 * The WebSocket server must run with a low rotation threshold, so that a
 * rotation starts after a short editing session:
 *
 *   VIP_RTC_WS_ROTATION_THRESHOLD_BYTES=16384
 *   VIP_RTC_WS_ROTATION_COOLDOWN_SECONDS=5
 *   VIP_RTC_WS_ROTATION_TIMEOUT_SECONDS=10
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
import {
	expect,
	type Browser,
	type BrowserContext,
	type Page,
} from '@playwright/test';
import { Editor, RequestUtils, test } from '@wordpress/e2e-test-utils-playwright';
import NodeWebSocket from 'ws';
import { WebsocketProvider } from 'y-websocket';
import * as Yjs from 'yjs';

/**
 * Internal dependencies
 */
import { createSharedWebSocketAdapter } from '../../../src/shared-websocket';
import { decodeMessage, encodeMessage } from '../../../websocket-server/protocol';
import {
	ROTATION_MESSAGE_TYPE,
	decodeServerRotationMessage,
	encodeServerRotationMessage,
} from '../../../websocket-server/rotation-protocol';

const METRICS_URL = process.env.METRICS_URL ?? 'http://localhost:9095/metrics';
const WP_ENV_DIR = process.env.WP_ENV_DIR ?? process.cwd();
const ROTATION_WAIT_MS = 30_000;
const WS_URL = process.env.WS_URL ?? 'ws://localhost:1241/_ws';
const WS_RESTART_COMMAND = process.env.WS_RESTART_COMMAND;

const SERVER_KINDS: Record< number, string > = {
	10: 'hold',
	11: 'rebuild',
	12: 'replace',
	13: 'release',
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
		if ( message.type !== 'data' || message.payload[ 0 ] !== ROTATION_MESSAGE_TYPE ) {
			return null;
		}
		const kinds = direction === 'in' ? SERVER_KINDS : CLIENT_KINDS;
		return kinds[ message.payload[ 1 ] ?? -1 ] ?? 'unknown';
	} catch {
		return null;
	}
}

/** Change the room payload of a multiplex `data` message. */
function rewriteRoomPayload( data: Buffer, rewrite: ( payload: Uint8Array ) => Uint8Array ): Buffer {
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
		ws.onMessage( message => {
			const kind = rotationKind( message, 'out' );
			if ( kind ) {
				tap.events.push( { direction: 'out', kind } );
				tap.onEvent?.( 'out', kind );
				if ( tap.dropOutgoing.has( kind ) ) {
					return;
				}
			}
			server.send( message );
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
			ws.send( data );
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

async function openEditor( name: string, context: BrowserContext, postId: number ): Promise< Tab > {
	const page = await context.newPage();
	const tap = await tapWebSockets( page );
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
	return { name, context, page, editor, tap };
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
	await expect
		.poll(
			async () => {
				contents = await Promise.all( tabs.map( contentOf ) );
				return contents.every( content => content === contents[ 0 ] );
			},
			{ timeout: 15_000 }
		)
		.toBe( true );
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
		.evaluateAll( elements => elements.map( element => element.getAttribute( 'aria-label' ) ?? '' ) );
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

async function clickParagraph( tab: Tab, text: string ): Promise< void > {
	await tab.editor.canvas.getByText( text, { exact: false } ).first().click();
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
		for ( const username of [ 'editor-b', 'editor-c' ] ) {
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

	test.afterEach( async ( { requestUtils } ) => {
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

	test( 'never rotates a room below the threshold', async ( { browser, page } ) => {
		const [ a, b ] = [
			await openEditor( 'admin', page.context(), postId ),
			await openEditor( 'editor-b', await login( browser, 'editor-b', password ), postId ),
		];
		tabs.push( b );
		await clickParagraph( a, 'Alpha paragraph.' );
		await a.page.keyboard.type( ' A few small edits.', { delay: 20 } );
		await clickParagraph( b, 'Beta paragraph.' );
		await b.page.keyboard.type( ' And a few more.', { delay: 20 } );
		await expectSameContent( [ a, b ] );
		// Longer than the check's debounce and longest wait.
		await a.page.waitForTimeout( 8_000 );
		for ( const tab of [ a, b ] ) {
			expect( count( tab.tap, 'in', 'hold' ) ).toBe( 0 );
		}
	} );

	test( 'does not rotate a room with a client that cannot rotate', async ( {
		page,
		requestUtils,
	} ) => {
		const a = await openEditor( 'admin', page.context(), postId );
		const skippedBefore = await rotations( 'skipped' );

		// An older client: it never says that it can rotate.
		const { token } = await requestUtils.rest< { token: string } >( {
			method: 'POST',
			path: '/vip-rtc/v1/websocket/auth',
			data: {
				syncObjectType: 'postType/post',
				syncObjectId: String( postId ),
				wpClientId: randomUUID(),
			},
		} );
		const doc = new Yjs.Doc();
		const older = new WebsocketProvider( WS_URL, `site-1/postType/post-${ postId }`, doc, {
			WebSocketPolyfill: createSharedWebSocketAdapter(
				WS_URL,
				NodeWebSocket as unknown as typeof WebSocket
			),
			params: { auth: token },
			disableBc: true,
		} );
		try {
			await expect.poll( () => older.synced, { timeout: 15_000 } ).toBe( true );
			await churn( a, 0, 400 );
			await expect
				.poll( () => rotations( 'skipped' ), { timeout: ROTATION_WAIT_MS } )
				.toBeGreaterThan( skippedBefore );
			expect( count( a.tap, 'in', 'hold' ) ).toBe( 0 );
		} finally {
			older.destroy();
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

		await churn( a, 0, 400 );
		await waitForEvent( b, 'in', 'hold' );
		// The first remote change after a tab opens replaces its block client
		// IDs, which clears its selection, so B selects the paragraph again.
		await clickParagraph( b, 'Beta paragraph.' );
		await b.page.keyboard.type( ' typed while held', { delay: 20 } );
		await Promise.all( [ a, b ].map( tab => waitForEvent( tab, 'in', 'release', 20_000 ) ) );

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
		await expect.poll( async () => occurrences( await contentOf( b ), 'B before.' ) ).toBe( 0 );
		b.tap.flush();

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
		tabs.push( { name: 'legacy', context, page: legacyPage, editor: new Editor( { page: legacyPage } ), tap } );
		await legacyPage.goto( `/wp-admin/post.php?post=${ postId }&action=edit` );

		await expect( legacyPage.getByText( /refresh the page/i ) ).toBeVisible( { timeout: 30_000 } );
		const hellos = count( tap, 'out', 'hello' );
		await legacyPage.waitForTimeout( 5000 );
		expect( count( tap, 'out', 'hello' ) ).toBe( hellos );
		await expectNoDisconnectNotice( a );
	} );

	test( 'keeps unsaved edits of a rotated post when every tab closes', async ( { browser, page } ) => {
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
} );
