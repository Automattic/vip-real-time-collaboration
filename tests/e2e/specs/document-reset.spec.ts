/**
 * WordPress dependencies
 */
import { expect, test } from '@wordpress/e2e-test-utils-playwright';

import type { Page } from '@playwright/test';

/**
 * Tests the reset of a document that grew too large.
 *
 * The WebSocket server must run with a small limit, or the test would have to
 * make megabytes of edit history:
 *
 *     VIP_RTC_WS_MAX_DOCUMENT_MB=0.03 VIP_RTC_WS_DOCUMENT_RESET_COOLDOWN_SECONDS=5
 *
 * The test is skipped when the server runs without that limit.
 */

interface SyncStatus {
	status: string;
	errorCode: string | null;
}

/** Read the sync connection status that Gutenberg shows its modal from. */
async function getSyncStatus( page: Page ): Promise< SyncStatus > {
	return page.evaluate( () => {
		// @ts-ignore - TypeScript is not aware of the wp global.
		const { data, privateApis } = window.wp;
		const { unlock } = privateApis.__dangerousOptInToUnstableAPIsOnlyForCoreModules(
			'I acknowledge private features are not for use in themes or plugins and doing so will break in the next version of WordPress.',
			'@wordpress/core-data'
		);
		const status = unlock( data.select( 'core' ) ).getSyncConnectionStatus();
		return {
			status: status?.status ?? 'none',
			errorCode: status?.error?.code ?? null,
		};
	} );
}

async function getPostContent( page: Page ): Promise< string > {
	return page.evaluate( () =>
		// @ts-ignore - TypeScript is not aware of the wp global.
		window.wp.data.select( 'core/editor' ).getEditedPostContent()
	);
}

/**
 * Replace the text of each paragraph several times. The length of the post
 * stays the same, but each change leaves a record in the Yjs document.
 */
async function addEditHistory( page: Page, rounds: number ): Promise< void > {
	await page.evaluate( async editRounds => {
		// @ts-ignore - TypeScript is not aware of the wp global.
		const { select, dispatch } = window.wp.data;
		const words = 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu'.split( ' ' );
		for ( let round = 0; round < editRounds; round += 1 ) {
			for ( const block of select( 'core/block-editor' ).getBlocks() ) {
				const text = Array.from(
					{ length: 40 },
					( _unused, index ) => words[ ( index * 7 + round * 3 + block.clientId.length ) % 12 ]
				)
					.sort( () => Math.random() - 0.5 )
					.join( ' ' );
				dispatch( 'core/block-editor' ).updateBlockAttributes( block.clientId, {
					content: text,
				} );
			}
			await new Promise( resolve => setTimeout( resolve, 50 ) );
		}
	}, rounds );
}

/** Size of the document that Gutenberg saved in post meta, in characters. */
async function getSavedDocumentSize( page: Page ): Promise< number > {
	return page.evaluate( async () => {
		// @ts-ignore - TypeScript is not aware of the wp global.
		const { apiFetch, data } = window.wp;
		const postId = data.select( 'core/editor' ).getCurrentPostId();
		const post = await apiFetch( { path: `/wp/v2/posts/${ postId }?context=edit` } );
		return ( post.meta?._crdt_document ?? '' ).length;
	} );
}

async function getResetCount(): Promise< number | null > {
	try {
		const response = await fetch(
			`http://localhost:${ process.env.METRICS_PORT ?? '9090' }/metrics`
		);
		const metrics = await response.text();
		return Array.from( metrics.matchAll( /^wpvip_rtc_document_resets_total\{[^}]*\} (\d+)$/gm ) )
			.map( match => Number( match[ 1 ] ) )
			.reduce( ( total, value ) => total + value, 0 );
	} catch {
		return null;
	}
}

test.describe( 'Document reset', () => {
	test.skip(
		! process.env.VIP_RTC_WS_MAX_DOCUMENT_MB,
		'Set VIP_RTC_WS_MAX_DOCUMENT_MB to the small limit that the WebSocket server runs with.'
	);

	test.afterEach( async ( { requestUtils } ) => {
		await requestUtils.deleteAllPosts();
	} );

	test( 'two tabs are told to reload, and the reloaded tabs get a small document with the unsaved edits', async ( {
		admin,
		editor,
		page,
	} ) => {
		test.setTimeout( 180_000 );
		const resetsBefore = await getResetCount();

		// A post with four paragraphs, saved as a draft.
		await admin.createNewPost();
		await page.waitForTimeout( 250 );
		await page.keyboard.type( 'A long-running post' );
		for ( let index = 0; index < 4; index += 1 ) {
			await editor.insertBlock( {
				name: 'core/paragraph',
				attributes: { content: `Paragraph ${ index } of the post.` },
			} );
		}
		await editor.saveDraft();
		const postUrl = page.url();

		// A second person opens the same post.
		const secondContext = await admin.browser.newContext( {
			storageState: await page.context().storageState(),
		} );
		const secondPage = await secondContext.newPage();
		await secondPage.goto( postUrl );
		await expect.poll( () => getSyncStatus( page ) ).toMatchObject( { status: 'connected' } );
		await expect.poll( () => getSyncStatus( secondPage ) ).toMatchObject( { status: 'connected' } );

		// Save and then edit, until the server resets the room. Each save stores
		// the document, with its history, in post meta. The edits after the last
		// save reach the server, but WordPress does not have them.
		let savedSizeBeforeReset = 0;
		let savedContent = '';
		for ( let attempt = 0; attempt < 80; attempt += 1 ) {
			if ( ( await getSyncStatus( page ) ).status !== 'connected' ) {
				break;
			}
			savedContent = await getPostContent( page );
			await editor.saveDraft();
			savedSizeBeforeReset = await getSavedDocumentSize( page );
			await addEditHistory( page, 1 );
		}

		// Both tabs stop syncing with the code for a required reload.
		await expect
			.poll( () => getSyncStatus( page ) )
			.toEqual( { status: 'disconnected', errorCode: 'document-reset-required' } );
		await expect
			.poll( () => getSyncStatus( secondPage ) )
			.toEqual( { status: 'disconnected', errorCode: 'document-reset-required' } );

		// The plugin shows its modal with the buttons to copy the post content and to reload.
		await expect( page.getByRole( 'button', { name: 'Copy Post Content' } ) ).toBeVisible( {
			timeout: 30_000,
		} );
		await expect( secondPage.getByRole( 'button', { name: 'Copy Post Content' } ) ).toBeVisible( {
			timeout: 30_000,
		} );
		await expect( page.getByRole( 'button', { name: 'Reload' } ) ).toBeVisible();
		await expect( secondPage.getByRole( 'button', { name: 'Reload' } ) ).toBeVisible();
		if ( resetsBefore !== null ) {
			expect( await getResetCount() ).toBe( resetsBefore + 1 );
		}

		// The second tab only received edits, so it shows what the server had at
		// the reset. That is more than the last saved version.
		const contentAtReset = await getPostContent( secondPage );
		expect( contentAtReset ).not.toBe( savedContent );
		// The reset changes nothing in WordPress, so the large document is still there.
		const savedSizeAtReset = await getSavedDocumentSize( page );
		expect( savedSizeAtReset ).toBeGreaterThanOrEqual( savedSizeBeforeReset );

		// The first tab reloads. It starts from the saved post and the large saved
		// document, and the server gives it the clean document with the unsaved edits.
		page.on( 'dialog', dialog => void dialog.accept() );
		secondPage.on( 'dialog', dialog => void dialog.accept() );
		await page.reload();
		await expect.poll( () => getSyncStatus( page ) ).toMatchObject( { status: 'connected' } );
		await expect.poll( () => getPostContent( page ) ).toBe( contentAtReset );

		// The next save writes the clean document to WordPress.
		await editor.saveDraft();
		// The limit in this test is small, so the clean document is about a
		// third of the old one. With a limit in megabytes the gain is far larger.
		await expect.poll( () => getSavedDocumentSize( page ) ).toBeLessThan( savedSizeAtReset / 2 );

		// The second tab reloads and joins the same document.
		await secondPage.reload();
		await expect.poll( () => getSyncStatus( secondPage ) ).toMatchObject( { status: 'connected' } );
		await expect.poll( () => getPostContent( secondPage ) ).toBe( contentAtReset );

		// The two tabs sync again, and the paragraphs are not duplicated.
		await editor.insertBlock( {
			name: 'core/paragraph',
			attributes: { content: 'Written after the reset.' },
		} );
		await expect.poll( () => getPostContent( secondPage ) ).toContain( 'Written after the reset.' );
		expect( await getPostContent( secondPage ) ).toBe( await getPostContent( page ) );
		expect( ( await getPostContent( page ) ).match( /<!-- wp:paragraph -->/g ) ).toHaveLength( 5 );
		expect( await getSyncStatus( page ) ).toMatchObject( { status: 'connected' } );
		expect( await getSyncStatus( secondPage ) ).toMatchObject( { status: 'connected' } );

		await secondPage.close();
		await secondContext.close();
	} );
} );
