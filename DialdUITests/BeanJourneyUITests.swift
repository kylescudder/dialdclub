import XCTest

final class BeanJourneyUITests: JourneyTestCase {
    func testABeanIsSavedOnlyWhenCompleteSurvivesRelaunchAndCanBeRemoved() throws {
        let email = try environment("E2E_BEAN_EMAIL")
        let password = try environment("E2E_BEAN_PASSWORD")
        let name = try environment("E2E_BEAN_NAME")
        launch(reset: true)
        signIn(email: email, password: password)
        waitForSignedIn()

        app.tabBars.buttons["Beans"].tap()
        XCTAssertTrue(app.staticTexts["No beans"].waitForExistence(timeout: 20), "A new account should have no beans")

        // Cancelling discards the draft.
        let add = app.navigationBars["Beans"].buttons["Add"]
        add.tap()
        replaceText(in: app.textFields["Bean or lot name"], with: "Discarded draft")
        app.buttons["Cancel"].tap()
        XCTAssertTrue(app.staticTexts["No beans"].waitForExistence(timeout: 10))

        // Save stays disabled until both the name and roaster are filled in.
        add.tap()
        let save = app.navigationBars["Add bean"].buttons["Save"]
        XCTAssertTrue(save.waitForExistence(timeout: 10))
        XCTAssertFalse(save.isEnabled)
        replaceText(in: app.textFields["Bean or lot name"], with: name)
        XCTAssertFalse(save.isEnabled)
        replaceText(in: app.textFields["Roaster"], with: "E2E Roasters")
        XCTAssertTrue(save.isEnabled)
        save.tap()
        // A bean row reads "<roaster> <name>" to VoiceOver.
        let row = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", name)).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 20))

        app.terminate()
        launch(reset: false)
        waitForSignedIn()
        app.tabBars.buttons["Beans"].tap()
        let saved = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", name)).firstMatch
        XCTAssertTrue(saved.waitForExistence(timeout: 20), "The bean did not survive a relaunch")

        saved.swipeLeft()
        app.buttons["Delete"].tap()
        XCTAssertTrue(waitToDisappear(saved), "The removed bean is still listed")
        XCTAssertTrue(app.staticTexts["No beans"].waitForExistence(timeout: 10))
        waitUntilSynced()
    }
}
