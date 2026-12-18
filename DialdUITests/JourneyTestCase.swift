import XCTest

/// Base for the native end-to-end journeys. They drive the real app against the
/// disposable backend that `bun run test:ios-e2e` starts, signing in through
/// the real sign-in screen with throwaway accounts it creates.
class JourneyTestCase: XCTestCase {
    var app: XCUIApplication!
    private var awaitingSavePasswordPrompt = false

    struct MissingEnvironment: Error, CustomStringConvertible {
        let name: String
        var description: String { "\(name) is missing; run these tests through `bun run test:ios-e2e`." }
    }

    override func setUpWithError() throws {
        continueAfterFailure = false
        app = XCUIApplication()
    }

    override func tearDownWithError() throws {
        let screenshot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        screenshot.name = "\(name) final screen"
        screenshot.lifetime = .keepAlways
        add(screenshot)
        app.terminate()
    }

    func environment(_ name: String) throws -> String {
        guard let value = ProcessInfo.processInfo.environment[name], !value.isEmpty else {
            throw MissingEnvironment(name: name)
        }
        return value
    }

    /// `reset` starts from a fresh install: no session, offline data or settings.
    func launch(reset: Bool) {
        app.launchArguments = reset ? ["-E2EResetLocalState"] : []
        app.launch()
    }

    func signIn(email: String, password: String) {
        let emailField = app.textFields["Email"]
        XCTAssertTrue(emailField.waitForExistence(timeout: 20), "The sign-in screen did not appear")
        replaceText(in: emailField, with: email)
        replaceText(in: app.secureTextFields["Password"], with: password)
        app.buttons["Sign in"].tap()
        awaitingSavePasswordPrompt = true
    }

    func replaceText(in field: XCUIElement, with text: String) {
        field.tap()
        let existing = (field.value as? String) ?? ""
        if !existing.isEmpty, existing != field.placeholderValue {
            field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: existing.count))
        }
        field.typeText(text)
    }

    var todayTab: XCUIElement { app.tabBars.buttons["Today"] }

    func waitForSignedIn(file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertTrue(todayTab.waitForExistence(timeout: 30), "The signed-in tabs did not appear", file: file, line: line)
        if awaitingSavePasswordPrompt {
            awaitingSavePasswordPrompt = false
            dismissSavePasswordPrompt()
        }
    }

    /// A signed app gets the system "Save Password?" sheet after a password
    /// sign-in. It arrives a moment after the tabs and swallows the next tap.
    private func dismissSavePasswordPrompt() {
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let candidates = [app.buttons["Not Now"], springboard.buttons["Not Now"]]
        let deadline = Date().addingTimeInterval(8)
        while Date() < deadline {
            if let notNow = candidates.first(where: { $0.exists }) {
                notNow.tap()
                _ = waitToDisappear(notNow, timeout: 5)
                return
            }
            Thread.sleep(forTimeInterval: 0.25)
        }
    }

    /// Scrolls the current list until `element` is on screen; lists load rows lazily.
    @discardableResult
    func scrollTo(_ element: XCUIElement, file: StaticString = #filePath, line: UInt = #line) -> XCUIElement {
        for _ in 0..<8 where !(element.exists && element.isHittable) {
            app.swipeUp()
        }
        XCTAssertTrue(element.waitForExistence(timeout: 5), "\(element) is not in the list", file: file, line: line)
        return element
    }

    /// Waits until Settings reports no queued changes, so the server has them.
    func waitUntilSynced(file: StaticString = #filePath, line: UInt = #line) {
        app.tabBars.buttons["Settings"].tap()
        XCTAssertTrue(app.navigationBars["Settings"].waitForExistence(timeout: 10), file: file, line: line)
        let synced = app.descendants(matching: .any)
            .matching(NSPredicate(format: "label CONTAINS 'Up to date' OR value CONTAINS 'Up to date'")).firstMatch
        scrollTo(app.links["View Diald on GitHub"], file: file, line: line)
        XCTAssertTrue(synced.waitForExistence(timeout: 60), "Changes did not finish syncing", file: file, line: line)
    }

    func waitToDisappear(_ element: XCUIElement, timeout: TimeInterval = 20) -> Bool {
        let gone = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: element)
        return XCTWaiter().wait(for: [gone], timeout: timeout) == .completed
    }
}
