package app.absentmotion.lele

fun main(args: Array<String>) {
    if (args.firstOrNull() == "--cloud-job") {
        app.absentmotion.desk.DeskMemory.tune()
        app.absentmotion.pc.runCloudJob(args[1])
        return
    }
    app.absentmotion.pc.main(args)
}
