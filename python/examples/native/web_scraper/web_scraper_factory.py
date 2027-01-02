#!/usr/bin/env python3
"""
Web Scraper Tool - Factory Pattern with Interactive Approval

Example: Crawl a small site using Matimo's web_scraper tool. Demonstrates
direct execution with interactive approval (web_scraper sets
requires_approval: true, same as extract_from_file/convert_to_file, because
it makes outbound HTTP requests to arbitrary domains).
"""

import asyncio
import sys

from dotenv import load_dotenv

from matimo import Matimo


# Failure accounting: an operation that is denied or fails must not exit 0.
# Non-interactive runs reject approvals (no terminal to ask), so they exit
# nonzero with this message instead of printing errors and "completing".
# To run unattended for real, pre-approve the tool, for example:
#   MATIMO_APPROVED_PATTERNS="<tool-name>" python <this-file>
_FAILURES: list[str] = []


def _fail(message: object = "") -> None:
    _FAILURES.append(str(message))
    print(message)


def _exit_if_failed() -> None:
    if _FAILURES:
        print(
            f"\nExample FAILED: {len(_FAILURES)} operation(s) did not succeed "
            "(approval denied or error, see above). Run in a terminal to "
            "approve interactively, or pre-approve with "
            "MATIMO_APPROVED_PATTERNS."
        )
        sys.exit(1)



def create_approval_callback():
    """Create an interactive approval callback for web-crawling operations."""

    async def approval_handler(request):
        """
        Handle approval requests interactively

        Args:
            request: ApprovalRequest with tool_name, description, params

        Returns:
            bool: True if approved, False otherwise
        """
        is_interactive = sys.stdin.isatty()

        print('\n' + '=' * 70)
        print('🔒 APPROVAL REQUIRED FOR WEB CRAWL')
        print('=' * 70)
        print(f'\n📋 Tool: {request.tool_name}')
        print(f'📝 Description: {request.description or "(no description provided)"}')
        print('\n🌐 Crawl Request:')
        print(f'   url: {request.params.get("url")}')
        print(f'   maxPages: {request.params.get("maxPages", 20)}')
        print(f'   maxDepth: {request.params.get("maxDepth", 3)}')

        if not is_interactive:
            _fail('\n❌ REJECTED - Non-interactive environment (no terminal)')
            print('\n💡 To pre-approve this tool in CI/scripts:')
            print('   export MATIMO_APPROVED_PATTERNS="web_scraper"')
            print('\n' + '=' * 70 + '\n')
            return False

        # Interactive mode: prompt user
        print('\n❓ User Action Required')
        user_input = input('   Type "yes" to approve or "no" to reject: ').strip().lower()
        approved = user_input in ('yes', 'y')

        print('   ✅ Operation APPROVED by user') if approved else _fail('   ❌ Operation REJECTED by user')
        print('=' * 70 + '\n')

        return approved

    return approval_handler


async def main():
    """
    Main entry point for web_scraper factory example

    Demonstrates:
    1️⃣ Crawling a small site bounded by maxPages/maxDepth
    """
    load_dotenv()

    # on_approval decides every call that needs approval, for this instance only.
    matimo = await Matimo.init(auto_discover=True, on_approval=create_approval_callback())

    print('=== Web Scraper Tool - Factory Pattern (Interactive Approval) ===\n')

    print('1️⃣ Crawling a small site (maxPages: 5, maxDepth: 1)\n')
    try:
        result = await matimo.execute(
            'web_scraper',
            {'url': 'https://example.com', 'maxPages': 5, 'maxDepth': 1, 'format': 'text'},
        )

        if result.get('success'):
            print(f'Domain: {result.get("domain")}')
            print(f'Pages crawled: {result.get("pagesCrawled")}')
            print(f'Truncated crawl: {result.get("truncatedCrawl")}')
            for page in result.get('pages', []):
                print(f'\n- {page["url"]} (depth {page["depth"]})')
                print(f'  title: {page["title"]}')
                print(f'  text preview: {(page.get("text") or "")[:150]}')
            if result.get('errors'):
                _fail(f'\nPages that failed to crawl: {result["errors"]}')
        else:
            _fail(f'Crawl failed: {result.get("error")}')
    except Exception as e:
        _fail(f'Error: {e}')

    print('---\n')


if __name__ == '__main__':
    asyncio.run(main())
    _exit_if_failed()
