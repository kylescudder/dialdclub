import XCTest

final class BrewQuotaUITests: JourneyTestCase {
    /// The account starts with four brews already on the server, created
    /// through the real upload route, so the free allowance has one left.
    func testTheFifthBrewSavesAndTheSixthOpensThePaywall() throws {
        let email = try environment("E2E_QUOTA_EMAIL")
        let password = try environment("E2E_QUOTA_PASSWORD")
        launch(reset: true)
        signIn(email: email, password: password)
        waitForSignedIn()
        XCTAssertTrue(app.staticTexts["Seeded brew 4"].waitForExistence(timeout: 30), "Server brews did not sync to the device")

        logBrew(title: "Fifth brew")
        XCTAssertTrue(app.staticTexts["Fifth brew"].waitForExistence(timeout: 20), "The fifth brew was not saved")

        logBrew(title: "Sixth brew")
        XCTAssertTrue(app.navigationBars["Supporter Monthly"].waitForExistence(timeout: 20), "The sixth brew did not open the paywall")
        app.swipeDown(velocity: .fast)
        app.navigationBars["Log brew"].buttons["Cancel"].tap()

        app.terminate()
        launch(reset: false)
        waitForSignedIn()
        XCTAssertTrue(app.staticTexts["Fifth brew"].waitForExistence(timeout: 20))
        XCTAssertFalse(app.staticTexts["Sixth brew"].exists, "A brew over the free limit was saved")
        waitUntilSynced()
    }

    private func logBrew(title: String) {
        todayTab.tap()
        app.navigationBars.buttons["Log brew"].tap()
        let save = app.navigationBars["Log brew"].buttons["Save"]
        XCTAssertTrue(save.waitForExistence(timeout: 10))
        replaceText(in: app.textFields["Title"], with: title)
        // A brew needs an extraction time before it can be saved.
        XCTAssertFalse(save.isEnabled)
        // The form loads rows lazily, so bring the extraction stepper on screen.
        scrollTo(app.steppers["Adjust by 5 seconds"].buttons["Increment"]).tap()
        XCTAssertTrue(save.isEnabled)
        save.tap()
    }
}
